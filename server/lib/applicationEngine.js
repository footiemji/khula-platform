// Core application-creation logic, extracted so the web widget, the
// agent-assisted flow, and (in spirit) WhatsApp all run through the exact
// same validation, affordability, risk, and record-construction path.
// Duplicating this logic per channel is how it drifts out of sync — one
// engine, three front doors.

const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const db = require('./db');
const { assessAffordability } = require('./affordability');
const { scoreApplication, decide } = require('./riskScore');
const { checkVerificationToken } = require('./otp');
const { checkHardGates, isValidSAIdChecksum } = require('./hardGates');

// PUBLIC_APP_URL needs a proper http(s):// scheme to build links that
// WhatsApp will actually render as tappable — a bare domain like
// "khulafs.co.za" (missing the scheme) gets sent as plain, unclickable
// text, which is exactly the kind of silent misconfiguration that's easy
// to miss until a real customer can't tap their document-upload link.
// This normalizes it defensively rather than trusting the env var is
// always set correctly.
function normalizeUrl(raw) {
  const trimmed = (raw || '').trim();
  if (!trimmed) return 'https://your-domain.example';
  if (/^https?:\/\//i.test(trimmed)) return trimmed.replace(/\/$/, '');
  return `https://${trimmed.replace(/\/$/, '')}`;
}

function getPublicAppUrl() {
  return normalizeUrl(process.env.PUBLIC_APP_URL);
}

// Reference numbers are shared in plain URLs (upload links, PDF downloads,
// sign links) with no separate authentication — the reference itself IS
// the access secret, the same pattern many services use for shareable
// links. That means it needs real entropy, not just a timestamp: a
// timestamp alone is guessable/enumerable by anyone with a rough idea of
// when an application was submitted, which is a genuine information
// disclosure risk (name, phone, income, employment are all visible via
// the status endpoint to anyone holding a valid reference). The random
// suffix below is what actually makes this safe to use as a bearer token.
function generateReference() {
  const stamp = Date.now().toString(36).toUpperCase();
  const random = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `KHULA-${stamp}${random}`;
}

// Loose check: does the payout account holder's name look like it's the
// same person as the applicant? This is a hint for the admin reviewer, NOT
// an authoritative match — the human review is still what actually decides.
function namesLooselyMatch(a, b) {
  const normalize = (s) => String(s || '').toLowerCase().replace(/[^a-z\s]/g, '').split(/\s+/).filter(Boolean).sort();
  const partsA = normalize(a);
  const partsB = normalize(b);
  if (!partsA.length || !partsB.length) return null;
  const overlap = partsA.filter((p) => partsB.includes(p));
  return overlap.length > 0;
}

function messageForDecision(decisionType, record, baseUrl) {
  const base = baseUrl ? normalizeUrl(baseUrl) : getPublicAppUrl();
  switch (decisionType) {
    case 'approved':
      // Deliberately neutral — no quote, no "congratulations," nothing
      // that could read as approval. Passing the initial affordability
      // check is necessary but not sufficient: identity, address,
      // employment, and the credit bureau still have to check out. The
      // quote only appears once ALL of that clears (see
      // server/routes/admin.js kyc-decision's 'verify' branch) — showing
      // it here, before KYC even starts, is exactly the "you thought you
      // were approved" problem this was built to fix.
      return `Thanks ${record.fullName.split(' ')[0]}! To continue, we need 4 things: a copy of your ID, proof of address, 3 months' bank statements (or latest payslip), and proof of your bank account. Upload them here: ${base}/upload.html?ref=${record.reference}\n\nOur team reviews within 1 business day — you'll be notified here once review is complete.`;
    case 'manual_review':
      return `Thanks ${record.fullName.split(' ')[0]}. Your application (${record.reference}) needs a quick human review — we'll be in touch on WhatsApp within 1 business day.`;
    case 'declined':
      return record.affordability?.suggestedAmount
        ? `Based on what you shared, R${Number(record.requestedAmount).toLocaleString('en-ZA')} isn't affordable right now, but R${Number(record.affordability.suggestedAmount).toLocaleString('en-ZA')} over the same term looks manageable. Reply to try that amount.`
        : `Based on what you shared, we can't offer a loan right now. Reference ${record.reference}.`;
    default:
      return `Your application (${record.reference}) has been received.`;
  }
}

/**
 * Validates and creates a loan application. Returns { ok: true, response }
 * on success, or { ok: false, status, error } on validation failure — the
 * caller (an Express route) maps that straight to an HTTP response.
 *
 * @param {object} input - raw application fields (same shape regardless of channel)
 * @param {object} options
 * @param {string} options.channel - 'web' | 'whatsapp' | 'agent_assisted'
 * @param {string} [options.baseUrl] - PUBLIC_APP_URL, for links in the message
 * @param {object} [options.agentContext] - { agentId, agentCode, agentName, shopName } when channel is 'agent_assisted'
 */
async function createApplication(input, options = {}) {
  // Final safety net, checked regardless of channel or how far a UI-level
  // check upstream may have been bypassed (a stale page, a direct API
  // call, etc). The real point of blocking here — not just in each
  // channel's own UI — is that this is the one place every application,
  // from any channel, actually has to pass through.
  if (process.env.APPLICATIONS_PAUSED === 'true') {
    return { ok: false, status: 503, error: "We're not accepting new applications right now — check back soon. Message us here if you'd like to be notified when we reopen." };
  }

  const { channel = 'web', baseUrl, agentContext = null } = options;
  const {
    fullName,
    idNumber,
    phoneNumber,
    alternatePhoneNumber,
    email,
    employmentType,
    employerName,
    employerAddress,
    employerPhone,
    jobTitle,
    monthsEmployed,
    salaryPaymentDate,
    netMonthlyIncome,
    grossMonthlyIncome,
    averageCommission3mo,
    averageOvertime3mo,
    monthlyExpenses,
    existingDebts, // array of { provider, type, balance, instalment } — replaces the old single existingDebtInstalments number
    requestedAmount,
    termMonths,
    loanPurpose,
    maritalStatus, // 'single' | 'married_in_community' | 'married_out_of_community' | 'divorced_widowed'
    residentialStatus, // 'own_bonded' | 'own_paid_off' | 'renting' | 'living_with_family'
    nationality, // 'sa_citizen' | 'permanent_resident'
    underDebtReview,
    isUnrehabilitatedInsolvent,
    popiaConsent,
    creditBureauConsent,
    declarationsAccepted, // single boolean covering the batched declaration set — see messageForDecision/UI for the itemized list shown to the applicant
    phoneVerificationToken,
    bankAccountHolder,
    bankName,
    accountNumber,
    branchCode,
  } = input || {};

  // ---- Consent & declarations (04_POPIA_Privacy_Notice + 07_Loan_Application_Form Section H) ----
  if (!popiaConsent) {
    return { ok: false, status: 400, error: 'POPIA consent is required before we can process an application.' };
  }
  if (!creditBureauConsent) {
    return { ok: false, status: 400, error: 'Credit bureau consent is required before we can process an application.' };
  }
  if (!declarationsAccepted) {
    return { ok: false, status: 400, error: 'You must accept the applicant declarations before we can process an application.' };
  }
  if (!fullName || !idNumber || !phoneNumber) {
    return { ok: false, status: 400, error: 'Full name, ID number and phone number are required.' };
  }
  if (!bankAccountHolder || !bankName || !accountNumber) {
    return { ok: false, status: 400, error: 'Payout bank account details (account holder, bank, account number) are required.' };
  }

  // Phone verification is required for every channel except WhatsApp
  // (messaging FROM a number is itself proof of control) — including
  // agent-assisted applications. This matters MORE in the agent channel,
  // not less: it's the check that stops an agent from enrolling people
  // using a phone number they don't actually control.
  if (channel !== 'whatsapp') {
    const verified = await checkVerificationToken(phoneNumber, phoneVerificationToken);
    if (!verified) {
      return { ok: false, status: 400, error: 'Phone number is not verified. Request and confirm a verification code first.' };
    }
  }

  const idClean = String(idNumber).replace(/\s/g, '');
  if (!/^\d{13}$/.test(idClean)) {
    return { ok: false, status: 400, error: 'ID number must be 13 digits.' };
  }
  if (!isValidSAIdChecksum(idClean)) {
    return { ok: false, status: 400, error: 'That ID number doesn\'t look valid — please check the digits and try again.' };
  }

  const accountClean = String(accountNumber).replace(/\s/g, '');
  if (!/^\d{6,17}$/.test(accountClean)) {
    return { ok: false, status: 400, error: 'Account number looks invalid — please check and re-enter.' };
  }

  // ---- Hard eligibility gates (04_Underwriting_Policy.docx Section 3) ----
  // These are bright-line disqualifiers, checked BEFORE affordability —
  // there's no path to approval regardless of how affordable the loan
  // looks if one of these fires.
  const gateResult = await checkHardGates({ idNumber: idClean, phoneNumber, underDebtReview, isUnrehabilitatedInsolvent });
  if (gateResult.blocked) {
    return { ok: false, status: 400, error: gateResult.reasons.join(' ') };
  }

  // ---- Itemized existing debts (replaces the old single aggregate number) ----
  const debtsList = Array.isArray(existingDebts) ? existingDebts.filter((d) => d && (d.balance || d.instalment)) : [];
  const totalExistingDebtInstalments = debtsList.reduce((sum, d) => sum + (Number(d.instalment) || 0), 0);

  // ---- Income calc with commission/overtime averaged at 50% (Underwriting Policy 5.1) ----
  const declaredNetIncome = Number(netMonthlyIncome) || 0;
  const commissionComponent = (Number(averageCommission3mo) || 0) * 0.5;
  const overtimeComponent = (Number(averageOvertime3mo) || 0) * 0.5;
  const effectiveNetIncome = declaredNetIncome + commissionComponent + overtimeComponent;

  const previousLoans = await db.filter('applications', (a) => a.idNumber === idClean && a.decision === 'approved');
  const thisCalendarYear = new Date().getFullYear();
  const previousLoansThisYear = previousLoans.filter((a) => new Date(a.createdAt).getFullYear() === thisCalendarYear);
  const isFirstLoan = previousLoansThisYear.length === 0;
  const missedPayments = previousLoans.filter((a) => a.repaymentStatus === 'missed').length;

  const affordability = assessAffordability({
    netMonthlyIncome: effectiveNetIncome,
    monthlyExpenses: Number(monthlyExpenses),
    existingDebtInstalments: totalExistingDebtInstalments,
    requestedAmount: Number(requestedAmount),
    termMonths: Number(termMonths),
    isFirstLoan,
  });

  if (affordability.errors && affordability.errors.length) {
    return { ok: false, status: 400, error: affordability.errors.join(' ') };
  }

  const risk = scoreApplication({
    employmentType,
    monthsEmployed: Number(monthsEmployed || 0),
    netMonthlyIncome: effectiveNetIncome,
    existingDebtInstalments: totalExistingDebtInstalments,
    requestedAmount: Number(requestedAmount),
    previousLoansWithKhula: previousLoans.length,
    missedPaymentsWithKhula: missedPayments,
  });

  const outcome = decide({ affordability, risk });

  const record = {
    id: uuidv4(),
    reference: generateReference(),
    createdAt: new Date().toISOString(),
    channel,
    agent: agentContext ? { agentId: agentContext.agentId, agentCode: agentContext.agentCode, agentName: agentContext.agentName, shopName: agentContext.shopName } : null,
    status: outcome.decision === 'approved' ? 'pending_kyc' : outcome.decision,
    decision: outcome.decision,
    fullName,
    idNumber: idClean,
    ageAtApplication: gateResult.age,
    phoneNumber,
    alternatePhoneNumber: alternatePhoneNumber || null,
    email: email || null,
    phoneVerified: channel === 'whatsapp' ? true : Boolean(phoneVerificationToken),
    maritalStatus: maritalStatus || null,
    residentialStatus: residentialStatus || null,
    nationality: nationality || null,
    employmentType,
    employerName: employerName || null,
    employerAddress: employerAddress || null,
    employerPhone: employerPhone || null,
    jobTitle: jobTitle || null,
    monthsEmployed: Number(monthsEmployed || 0),
    salaryPaymentDate: salaryPaymentDate || null,
    netMonthlyIncome: declaredNetIncome,
    grossMonthlyIncome: grossMonthlyIncome ? Number(grossMonthlyIncome) : null,
    averageCommission3mo: averageCommission3mo ? Number(averageCommission3mo) : 0,
    averageOvertime3mo: averageOvertime3mo ? Number(averageOvertime3mo) : 0,
    effectiveNetIncome,
    monthlyExpenses: Number(monthlyExpenses),
    existingDebts: debtsList,
    existingDebtInstalments: totalExistingDebtInstalments,
    requestedAmount: Number(requestedAmount),
    termMonths: Number(termMonths),
    loanPurpose: loanPurpose || null,
    underDebtReview: Boolean(underDebtReview),
    popiaConsent: true,
    popiaConsentAt: new Date().toISOString(),
    creditBureauConsent: true,
    creditBureauConsentAt: new Date().toISOString(),
    declarationsAccepted: true,
    declarationsAcceptedAt: new Date().toISOString(),
    bankAccountHolder,
    bankName,
    accountNumber: accountClean,
    branchCode: branchCode || null,
    payoutNameLooselyMatches: namesLooselyMatch(fullName, bankAccountHolder),
    affordability,
    risk,
    kyc: {
      status: outcome.decision === 'approved' ? 'awaiting_documents' : 'not_applicable',
      identityVerified: false,
      addressVerified: false,
      employmentVerified: false,
      payoutAccountVerified: false,
      documents: [],
      reviewedBy: null,
      reviewedAt: null,
      auditLog: [],
    },
    underwriting: {
      bureauChecked: false,
      bureauCheckedBy: null,
      bureauCheckedAt: null,
      employmentConfirmed: null,
      creditRecordClean: null,
      judgmentsOrDefaultsFound: null,
      notes: null,
      // Declared vs. verified income — 05_Affordability_Assessment.docx
      // Section B. Populated by admin during KYC review, not at
      // application time — the applicant's own figures are what's used
      // above; this is where a reviewer records what the documents
      // actually show, if it differs.
      verifiedNetMonthlyIncome: null,
      verifiedMonthlyExpenses: null,
      incomeVerificationNote: null,
    },
    collections: {
      debicheckStatus: 'not_started', // not_started | mandate_sent | mandate_confirmed | mandate_declined
      mandateReference: null,
      mandateSentAt: null,
      mandateConfirmedAt: null,
    },
    disbursement: {
      status: 'not_applicable', // not_applicable (pre-signature) | pending_mandate | disbursed
      disbursedAt: null,
      confirmedBy: null,
    },
    legal: {
      section129NoticeSent: false,
      section129SentAt: null,
      handedToCollector: false,
      handedToCollectorAt: null,
      collectorReference: null,
      magistratesCourtJudgment: false,
      judgmentDate: null,
      judgmentReference: null,
      enforcementMechanism: null, // 'eao' | 'garnishee' | 'warrant_of_execution' | null
      enforcementInitiatedAt: null,
      notes: [],
    },
    signature: null,
    reconsiderationDeadline: null,
    adminNotes: [],
  };

  await db.insert('applications', record);

  return {
    ok: true,
    response: {
      reference: record.reference,
      decision: record.decision,
      status: record.status,
      proposedInstalment: affordability.proposedInstalment,
      suggestedAmount: affordability.suggestedAmount,
      quotation: affordability.quotation,
      message: messageForDecision(outcome.decision, record, baseUrl),
    },
  };
}

const { buildRepaymentSchedule } = require('./repaymentSchedule');

const RECONSIDERATION_DAYS = Number(process.env.RECONSIDERATION_DAYS || 5);

function addBusinessDays(date, days) {
  const result = new Date(date);
  let added = 0;
  while (added < days) {
    result.setDate(result.getDate() + 1);
    const day = result.getDay();
    if (day !== 0 && day !== 6) added += 1;
  }
  return result;
}

/**
 * Signs a loan agreement — shared between the HTTP route (applications.js)
 * and the WhatsApp status-check flow, so a customer can sign from either
 * channel through the exact same logic. Returns { ok: true, application }
 * or { ok: false, status, error }.
 */
async function signApplication(reference, typedFullName, ipAddress) {
  if (!typedFullName) return { ok: false, status: 400, error: 'Typed full name is required to sign.' };

  const app = await db.find('applications', (a) => a.reference === reference);
  if (!app) return { ok: false, status: 404, error: 'Application not found.' };
  if (app.status !== 'awaiting_signature') {
    return { ok: false, status: 400, error: `Application is not awaiting signature (status: ${app.status}).` };
  }
  if (typedFullName.trim().toLowerCase() !== app.fullName.trim().toLowerCase()) {
    return { ok: false, status: 400, error: 'Typed name must match the name on the application.' };
  }

  const signedAt = new Date();
  const reconsiderationDeadline = addBusinessDays(signedAt, RECONSIDERATION_DAYS);
  const repaymentSchedule = buildRepaymentSchedule(signedAt, app.affordability?.quotation?.schedule || [], app.salaryPaymentDate);

  const updated = await db.update(
    'applications',
    (a) => a.reference === reference,
    (a) => ({
      ...a,
      status: 'active',
      signature: { typedFullName, signedAt: signedAt.toISOString(), ip: ipAddress || null },
      reconsiderationDeadline: reconsiderationDeadline.toISOString(),
      disbursement: { ...a.disbursement, status: 'pending_mandate' },
      collections: { ...a.collections, repaymentSchedule },
    })
  );

  return { ok: true, application: updated, reconsiderationDeadline };
}

module.exports = { createApplication, generateReference, namesLooselyMatch, messageForDecision, signApplication, RECONSIDERATION_DAYS, getPublicAppUrl };
