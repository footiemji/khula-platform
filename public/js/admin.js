(() => {
  const loginView = document.getElementById('loginView');
  const dashboardView = document.getElementById('dashboardView');
  const loginBtn = document.getElementById('loginBtn');
  const loginError = document.getElementById('loginError');
  const statusFilter = document.getElementById('statusFilter');

  let token = sessionStorage.getItem('khula_admin_token') || null;

  async function login() {
    loginError.textContent = '';
    const email = document.getElementById('loginEmail').value.trim();
    const password = document.getElementById('loginPassword').value;
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const data = await res.json();
      if (!res.ok) { loginError.textContent = data.error || 'Login failed.'; return; }
      token = data.token;
      sessionStorage.setItem('khula_admin_token', token);
      document.getElementById('adminEmailLabel').textContent = email;
      showDashboard();
    } catch {
      loginError.textContent = 'Could not reach the server.';
    }
  }

  async function authedFetch(url, opts = {}) {
    const res = await fetch(url, {
      ...opts,
      headers: { ...(opts.headers || {}), Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    if (res.status === 401) {
      sessionStorage.removeItem('khula_admin_token');
      token = null;
      loginView.style.display = 'block';
      dashboardView.style.display = 'none';
      throw new Error('Unauthorized');
    }
    return res;
  }

  function fmtCurrency(n) { return `R${Number(n || 0).toLocaleString('en-ZA')}`; }

  // A failed /api/admin/stats or /api/admin/applications call (most likely
  // cause: the database is unreachable — see whatsapp-status's
  // databaseReachable check, which surfaces this same failure with a
  // specific reason) used to render as silent "undefined" stat cards and a
  // blank table, with no indication anything was wrong. This banner makes
  // that failure visible and names the likely cause instead.
  function showDataError(context, message) {
    const banner = document.getElementById('dataErrorBanner');
    banner.style.display = 'block';
    banner.innerHTML = `<div style="background:rgba(226,75,74,0.12); border:1px solid var(--danger); border-radius:10px; padding:12px 16px; font-size:13px;">⚠️ Could not load ${context}: <strong>${message}</strong>. This usually means the database is unreachable (check the WhatsApp/system status banner below, and the Postgres instance in Render) rather than a problem with this page.</div>`;
  }
  function clearDataError() {
    const banner = document.getElementById('dataErrorBanner');
    banner.style.display = 'none';
    banner.innerHTML = '';
  }

  async function loadStats() {
    const res = await authedFetch('/api/admin/stats');
    const s = await res.json();
    if (!res.ok) { showDataError('stats', s.error || `HTTP ${res.status}`); return; }
    clearDataError();
    const cards = [
      { label: 'Total applications', num: s.total },
      { label: 'Approved', num: s.approved },
      { label: 'Manual review', num: s.manualReview },
      { label: 'Active loans', num: s.active },
      { label: 'Disbursed (active)', num: fmtCurrency(s.totalDisbursed) },
    ];
    document.getElementById('statCards').innerHTML = cards
      .map((c) => `<div class="stat-card"><div class="num">${c.num}</div><div class="label">${c.label}</div></div>`)
      .join('');
  }

  async function loadApplications() {
    const status = statusFilter.value;
    const res = await authedFetch(`/api/admin/applications${status ? `?status=${encodeURIComponent(status)}` : ''}`);
    const apps = await res.json();
    if (!res.ok || !Array.isArray(apps)) {
      showDataError('applications', (apps && apps.error) || `HTTP ${res.status}`);
      document.getElementById('appRows').innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--ink-soft);padding:24px;">Could not load applications — see the error above.</td></tr>';
      return;
    }
    const rows = apps.map((a) => `
      <tr>
        <td class="mono">${a.reference}</td>
        <td>${a.fullName}<br><a href="tel:${a.phoneNumber}" style="color:var(--forest);font-size:12.5px;font-weight:600;text-decoration:none;">📞 ${a.phoneNumber}</a></td>
        <td>${a.channel}${a.agent ? `<br><span style="font-size:10.5px;color:var(--ink-soft);">via ${a.agent.shopName}</span>` : ''}</td>
        <td>${fmtCurrency(a.requestedAmount)}</td>
        <td>${a.termMonths}mo</td>
        <td><span class="pill ${a.status}">${a.status.replace(/_/g, ' ')}</span>${a.reconsiderationDeadline ? `<br><span style="font-size:10.5px;color:var(--ink-soft);">cancel by ${new Date(a.reconsiderationDeadline).toLocaleDateString('en-ZA')}</span>` : ''}</td>
        <td>${a.risk ? `${a.risk.score} · ${a.risk.band.replace('_', ' ')}` : '—'}</td>
        <td class="row-actions">
          ${a.decision === 'manual_review' ? `
            <button class="approve" data-ref="${a.reference}" data-action="approved">Approve</button>
            <button class="decline" data-ref="${a.reference}" data-action="declined">Decline</button>
          ` : ''}
          ${a.status === 'pending_kyc' ? `<button class="review-kyc" data-ref="${a.reference}">Review KYC</button>` : ''}
          ${a.status === 'active' && a.collections?.debicheckStatus === 'not_started' ? `<button class="review-kyc" data-ref="${a.reference}" data-debicheck="1">Start DebiCheck</button>` : ''}
          ${a.status === 'active' && a.collections?.debicheckStatus === 'mandate_declined' ? `<button class="review-kyc" data-ref="${a.reference}" data-debicheck="1">Resend DebiCheck</button>` : ''}
          ${a.status === 'active' && a.collections?.debicheckStatus === 'mandate_sent' ? `
            <button class="row-actions-mandate-confirm" data-ref="${a.reference}" style="border:1px solid var(--forest);color:var(--forest);background:var(--white);border-radius:8px;padding:4px 8px;font-size:11px;cursor:pointer;">Confirm mandate</button>
            <button class="row-actions-mandate-decline" data-ref="${a.reference}" style="border:1px solid var(--danger);color:var(--danger);background:var(--white);border-radius:8px;padding:4px 8px;font-size:11px;cursor:pointer;">Decline</button>
          ` : ''}
          ${a.status === 'active' && a.collections?.debicheckStatus && !['not_started', 'mandate_sent', 'mandate_declined'].includes(a.collections.debicheckStatus) ? `<span style="font-size:11.5px;color:var(--ink-soft);">DebiCheck: ${a.collections.debicheckStatus.replace(/_/g, ' ')}${a.disbursement?.status === 'disbursed' ? ' · Disbursed' : ''}</span>` : ''}
          ${['active', 'completed'].includes(a.status) && a.collections?.repaymentSchedule?.length ? `<button class="review-kyc" data-ref="${a.reference}" data-repayments="1">Repayments</button>` : ''}
          ${a.status === 'active' && (a.collections?.repaymentSchedule || []).some(i => i.status === 'overdue') ? `<button class="review-kyc" data-ref="${a.reference}" data-legal="1" style="border-color:var(--danger);color:var(--danger);">Legal</button>` : ''}
          <button class="review-kyc" data-ref="${a.reference}" data-notify="1">Notify</button>
          ${!['manual_review'].includes(a.decision) && a.status !== 'pending_kyc' && !(a.status === 'active') ? '—' : ''}
        </td>
      </tr>
    `).join('');
    document.getElementById('appRows').innerHTML = rows || '<tr><td colspan="8" style="text-align:center;color:var(--ink-soft);padding:24px;">No applications yet.</td></tr>';

    document.querySelectorAll('.row-actions button.approve, .row-actions button.decline').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await authedFetch(`/api/admin/applications/${btn.dataset.ref}/decision`, {
          method: 'POST',
          body: JSON.stringify({ decision: btn.dataset.action }),
        });
        await refresh();
      });
    });

    document.querySelectorAll('.row-actions button.review-kyc:not([data-debicheck])').forEach((btn) => {
      btn.addEventListener('click', () => openKycModal(btn.dataset.ref));
    });

    document.querySelectorAll('.row-actions button[data-debicheck]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm('Send a DebiCheck mandate request for this loan?')) return;
        const res = await authedFetch(`/api/admin/applications/${btn.dataset.ref}/debicheck`, { method: 'POST' });
        const data = await res.json();
        if (data.debicheckNote) alert(data.debicheckNote);
        await refresh();
      });
    });

    document.querySelectorAll('.row-actions-mandate-confirm').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm('Confirm this mandate was accepted by the borrower\'s bank? This releases disbursement and notifies the customer.')) return;
        await authedFetch(`/api/admin/applications/${btn.dataset.ref}/mandate/confirm`, { method: 'POST' });
        await refresh();
      });
    });

    document.querySelectorAll('.row-actions-mandate-decline').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const note = prompt('Optional note (why the mandate wasn\'t confirmed):') || '';
        if (!confirm('Mark this mandate as declined? Funds will NOT be disbursed, and the customer will be notified.')) return;
        await authedFetch(`/api/admin/applications/${btn.dataset.ref}/mandate/decline`, { method: 'POST', body: JSON.stringify({ note }) });
        await refresh();
      });
    });

    document.querySelectorAll('.row-actions button[data-repayments]').forEach((btn) => {
      btn.addEventListener('click', () => openRepaymentsModal(btn.dataset.ref));
    });

    document.querySelectorAll('.row-actions button[data-legal]').forEach((btn) => {
      btn.addEventListener('click', () => openLegalModal(btn.dataset.ref));
    });

    document.querySelectorAll('.row-actions button[data-notify]').forEach((btn) => {
      btn.addEventListener('click', () => openNotifyModal(btn.dataset.ref));
    });
  }

  async function refresh() {
    await Promise.all([loadStats(), loadApplications(), loadWhatsAppStatus()]);
  }

  // A real, always-visible check instead of guessing whether OTPs/
  // reminders will actually deliver. If the template isn't wired up, this
  // is what would have caught it immediately instead of debugging blind.
  async function loadWhatsAppStatus() {
    const banner = document.getElementById('whatsappStatusBanner');
    try {
      const res = await authedFetch('/api/admin/whatsapp-status');
      const s = await res.json();
      const missing = [];
      if (!s.accessTokenSet) missing.push('WHATSAPP_ACCESS_TOKEN');
      if (!s.phoneNumberIdSet) missing.push('WHATSAPP_PHONE_NUMBER_ID');
      if (!s.businessNumberSet) missing.push('WHATSAPP_BUSINESS_NUMBER');

      // Checked first, and shown even over a missing-env-var banner,
      // because a database outage breaks OTP delivery AND the dashboard's
      // own stats/applications load at the same time — this is very
      // likely the explanation if both look broken together, and it's a
      // live fact rather than a guess.
      if (!s.databaseReachable) {
        banner.style.display = 'block';
        banner.innerHTML = `<div style="background:rgba(226,75,74,0.12); border:1px solid var(--danger); border-radius:10px; padding:12px 16px; font-size:13px;">⚠️ <strong>The database is unreachable</strong>${s.databaseCheckError ? `: ${s.databaseCheckError}` : ''}. This is almost certainly why OTPs aren't sending (every code is recorded in the database before it's sent) and why the stats/applications above look wrong — not a WhatsApp configuration problem. Check the Postgres instance in Render (is it still running, not suspended or deleted?) and that <code>DATABASE_URL</code> on the web service still matches it.</div>`;
      } else if (s.tokenValid === false) {
        banner.style.display = 'block';
        banner.innerHTML = `<div style="background:rgba(226,75,74,0.12); border:1px solid var(--danger); border-radius:10px; padding:12px 16px; font-size:13px;">⚠️ <strong>Your WhatsApp access token was rejected by Meta</strong>: ${s.tokenCheckError || 'unknown error'}. The env var is set, but Meta is no longer accepting it — this is why nothing is sending, OTPs included. Generate a fresh System User permanent token in Meta Business Manager and update <code>WHATSAPP_ACCESS_TOKEN</code> in Render.</div>`;
      } else if (missing.length > 0) {
        banner.style.display = 'block';
        banner.innerHTML = `<div style="background:rgba(226,75,74,0.12); border:1px solid var(--danger); border-radius:10px; padding:12px 16px; font-size:13px;">⚠️ WhatsApp isn't fully configured — missing: <strong>${missing.join(', ')}</strong>. Nothing will send until these are set in Render.</div>`;
      } else if (!s.publicAppUrlConfigured) {
        banner.style.display = 'block';
        banner.innerHTML = `<div style="background:rgba(226,75,74,0.12); border:1px solid var(--danger); border-radius:10px; padding:12px 16px; font-size:13px;">⚠️ <code>PUBLIC_APP_URL</code> isn't set — every document-upload and quote link sent to customers is currently pointing at a fake placeholder domain (<code>${s.publicAppUrl}</code>). Set <code>PUBLIC_APP_URL=https://www.khulafs.co.za</code> in Render immediately.</div>`;
      } else if (!s.otpTemplateConfigured) {
        banner.style.display = 'block';
        banner.innerHTML = `<div style="background:rgba(200,155,42,0.12); border:1px solid var(--gold); border-radius:10px; padding:12px 16px; font-size:13px;">📋 OTPs are sending as <strong>plain text</strong> — this only delivers within 24 hours of the customer messaging in first. If your Authentication template is approved on Meta's side, set <code>WHATSAPP_OTP_TEMPLATE_NAME</code> (and <code>WHATSAPP_OTP_TEMPLATE_LANG</code> if not English) in Render to switch to reliable template delivery.</div>`;
      } else {
        banner.style.display = 'block';
        banner.innerHTML = `<div style="background:rgba(44,95,45,0.12); border:1px solid var(--forest); border-radius:10px; padding:12px 16px; font-size:13px;">✓ WhatsApp fully configured — token verified live with Meta, links point to <strong>${s.publicAppUrl}</strong>, OTPs sending via template <strong>${s.otpTemplateName}</strong> (${s.otpTemplateLang}).</div>`;
      }
    } catch {
      banner.style.display = 'none';
    }
  }

  // ---------------- Tabs ----------------
  const tabApplications = document.getElementById('tabApplications');
  const tabAgents = document.getElementById('tabAgents');
  const tabMargins = document.getElementById('tabMargins');
  const applicationsPanel = document.getElementById('applicationsPanel');
  const agentsPanel = document.getElementById('agentsPanel');
  const marginsPanel = document.getElementById('marginsPanel');

  function setActiveTab(tab) {
    [tabApplications, tabAgents, tabMargins].forEach(b => b.classList.remove('active'));
    [applicationsPanel, agentsPanel, marginsPanel].forEach(p => { p.style.display = 'none'; });
    tab.btn.classList.add('active');
    tab.panel.style.display = 'block';
  }

  tabApplications.addEventListener('click', () => setActiveTab({ btn: tabApplications, panel: applicationsPanel }));
  tabAgents.addEventListener('click', () => {
    setActiveTab({ btn: tabAgents, panel: agentsPanel });
    loadAgents();
  });
  tabMargins.addEventListener('click', () => setActiveTab({ btn: tabMargins, panel: marginsPanel }));

  // ---------------- Agent management ----------------
  document.getElementById('showAddAgentBtn').addEventListener('click', () => {
    const form = document.getElementById('addAgentForm');
    form.style.display = form.style.display === 'none' ? 'block' : 'none';
  });

  document.getElementById('createAgentBtn').addEventListener('click', async () => {
    const errorEl = document.getElementById('agentFormError');
    errorEl.textContent = '';
    const body = {
      name: document.getElementById('newAgentName').value.trim(),
      shopName: document.getElementById('newAgentShop').value.trim(),
      location: document.getElementById('newAgentLocation').value.trim(),
      pin: document.getElementById('newAgentPin').value.trim(),
    };
    try {
      const res = await authedFetch('/api/admin/agents', { method: 'POST', body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) { errorEl.textContent = data.error; return; }
      alert(`Agent created — code ${data.agentCode}, PIN ${body.pin}. Write these down and give them to the agent; the PIN won't be shown again.`);
      document.getElementById('newAgentName').value = '';
      document.getElementById('newAgentShop').value = '';
      document.getElementById('newAgentLocation').value = '';
      document.getElementById('newAgentPin').value = '';
      document.getElementById('addAgentForm').style.display = 'none';
      loadAgents();
    } catch {
      errorEl.textContent = 'Could not reach the server.';
    }
  });

  async function loadAgents() {
    const res = await authedFetch('/api/admin/agents');
    const agents = await res.json();
    const rows = agents.map((a) => `
      <tr>
        <td class="mono">${a.agentCode}</td>
        <td>${a.name}</td>
        <td>${a.shopName}${a.location ? `<br><span style="font-size:11px;color:var(--ink-soft);">${a.location}</span>` : ''}</td>
        <td>${a.applicationsSubmitted}</td>
        <td>${a.loansActive}</td>
        <td><span class="pill ${a.active ? 'active' : 'inactive'}">${a.active ? 'active' : 'deactivated'}</span></td>
        <td>${a.active ? `<button class="decline deactivate-agent" data-id="${a.id}" style="border:1px solid var(--danger);color:var(--danger);background:var(--white);border-radius:8px;padding:5px 10px;font-size:12px;cursor:pointer;">Deactivate</button>` : '—'}</td>
      </tr>
    `).join('');
    document.getElementById('agentRows').innerHTML = rows || '<tr><td colspan="7" style="text-align:center;color:var(--ink-soft);padding:24px;">No agents yet.</td></tr>';

    document.querySelectorAll('.deactivate-agent').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm('Deactivate this agent? They will no longer be able to log in.')) return;
        await authedFetch(`/api/admin/agents/${btn.dataset.id}/deactivate`, { method: 'POST' });
        loadAgents();
      });
    });
  }

  // ---------------- KYC review modal ----------------
  const kycModal = document.getElementById('kycModal');
  const kycBody = document.getElementById('kycModalBody');

  const DOC_LABELS = { id_document: 'Copy of ID', proof_of_address: 'Proof of address', proof_of_income: 'Proof of income', proof_of_bank_account: 'Proof of bank account' };

  async function openKycModal(reference) {
    kycBody.innerHTML = '<p>Loading…</p>';
    kycModal.style.display = 'flex';
    try {
      const res = await authedFetch(`/api/admin/applications?status=pending_kyc`);
      const apps = await res.json();
      const app = apps.find((a) => a.reference === reference);
      if (!app) { kycBody.innerHTML = '<p>Application not found or no longer pending KYC.</p>'; return; }
      renderKycModal(app);
    } catch {
      kycBody.innerHTML = '<p>Could not load application.</p>';
    }
  }

  function renderKycModal(app) {
    const docs = app.kyc?.documents || [];
    const docRows = ['id_document', 'proof_of_address', 'proof_of_income', 'proof_of_bank_account'].map((type) => {
      const doc = docs.find((d) => d.type === type);
      return `
        <div class="kyc-doc-row">
          <span>${DOC_LABELS[type]}</span>
          ${doc
            ? `<button class="view-doc" data-ref="${app.reference}" data-doc="${doc.id}">View</button>`
            : `<span style="color:var(--ink-soft);font-size:12.5px;">Not uploaded</span>`}
        </div>
      `;
    }).join('');

    const nameMatchBadge = app.payoutNameLooselyMatches === false
      ? `<span style="color:var(--danger);font-weight:600;">⚠ Payout name doesn't obviously match applicant name — check carefully</span>`
      : app.payoutNameLooselyMatches === true
        ? `<span style="color:var(--forest);">✓ Names appear to match</span>`
        : '';

    const q = app.affordability?.quotation;
    const quoteSummary = q ? `
      <div class="kyc-quote-box">
        <strong>Quote:</strong> ${(q.monthlyInterestRate * 100).toFixed(1)}%/mo interest · R${q.initiationFee.toFixed(2)} initiation ·
        R${q.monthlyServiceFee.toFixed(2)}/mo service · insurance from R${q.schedule[0].insurancePremium.toFixed(2)}/mo ·
        <strong>total repayable R${q.totalRepayable.toFixed(2)}</strong>
        ${q.aboveShortTermCreditCeiling ? `<br><span style="color:var(--danger);">⚠ Above R${q.shortTermCreditCeiling} — confirm fee/interest bracket with compliance</span>` : ''}
      </div>` : '';

    const bureau = app.underwriting || {};
    const bureauSection = bureau.bureauChecked ? `
      <div class="kyc-bureau-box">
        <strong>Bureau check recorded</strong> by ${bureau.bureauCheckedBy} on ${new Date(bureau.bureauCheckedAt).toLocaleString('en-ZA')}<br>
        Employment confirmed: ${bureau.employmentConfirmed ? 'Yes' : 'No'} · Credit record clean: ${bureau.creditRecordClean ? 'Yes' : 'No'} ·
        Judgments/defaults found: ${bureau.judgmentsOrDefaultsFound ? 'Yes ⚠' : 'No'}
        ${bureau.notes ? `<br>Notes: ${bureau.notes}` : ''}
      </div>
    ` : `
      <div class="kyc-bureau-box kyc-bureau-pending">
        <strong>No bureau/credit check recorded yet.</strong> This is required before KYC can be verified. Check the applicant manually (employment, credit record, judgments/defaults) and record the result:
        <div class="field" style="margin-top:8px;"><label><input type="checkbox" id="bureauEmployment" /> Employment confirmed</label></div>
        <div class="field"><label><input type="checkbox" id="bureauCreditClean" /> Credit record appears clean</label></div>
        <div class="field"><label><input type="checkbox" id="bureauJudgments" /> Judgments or defaults found</label></div>
        <div class="field"><label>Notes</label><textarea id="bureauNotes" rows="2"></textarea></div>
        <button class="btn-primary" id="recordBureauBtn" style="background:var(--forest); margin-top:6px;">Record bureau check</button>
      </div>
    `;

    kycBody.innerHTML = `
      <h3 class="display" style="margin-top:0;">${app.fullName} · ${app.reference}</h3>
      <p style="color:var(--ink-soft);font-size:13px;">${app.phoneNumber} · R${app.requestedAmount} over ${app.termMonths} months</p>
      ${quoteSummary}

      <div class="kyc-payout-box">
        <strong>Payout account:</strong> ${app.bankAccountHolder} · ${app.bankName} · ${app.accountNumberMasked || ''}<br>
        ${nameMatchBadge}
      </div>

      <div class="kyc-docs">${docRows}</div>

      <div class="field" style="margin-top:18px;">
        <label><input type="checkbox" id="checkIdentity" /> Identity confirmed against ID document</label>
      </div>
      <div class="field">
        <label><input type="checkbox" id="checkAddress" /> Address confirmed against proof of address</label>
      </div>
      <div class="field">
        <label><input type="checkbox" id="checkEmployment" /> Income/employment confirmed against proof of income</label>
      </div>
      <div class="field">
        <label><input type="checkbox" id="checkPayoutAccount" /> Payout account confirmed in borrower's name</label>
      </div>

      ${bureauSection}

      <div class="field" style="margin-top:12px;">
        <label>Note (optional)</label>
        <textarea id="kycNote" rows="2"></textarea>
      </div>

      <div style="display:flex; gap:10px; margin-top:10px;">
        <button class="btn-primary" id="verifyBtn" style="background:var(--forest);">Verify &amp; unlock signing</button>
        <button class="btn-primary" id="rejectBtn" style="background:var(--danger);">Reject</button>
        <button class="btn-primary" id="closeKycBtn" style="background:transparent;color:var(--ink);border:1px solid rgba(22,50,26,0.2);">Close</button>
      </div>
      <p class="error-msg" id="kycError"></p>
    `;

    kycBody.querySelectorAll('.view-doc').forEach((btn) => {
      btn.addEventListener('click', () => viewDocument(btn.dataset.ref, btn.dataset.doc));
    });

    document.getElementById('closeKycBtn').addEventListener('click', () => { kycModal.style.display = 'none'; });

    const recordBureauBtn = document.getElementById('recordBureauBtn');
    if (recordBureauBtn) {
      recordBureauBtn.addEventListener('click', async () => {
        const body = {
          employmentConfirmed: document.getElementById('bureauEmployment').checked,
          creditRecordClean: document.getElementById('bureauCreditClean').checked,
          judgmentsOrDefaultsFound: document.getElementById('bureauJudgments').checked,
          notes: document.getElementById('bureauNotes').value,
        };
        const res = await authedFetch(`/api/admin/applications/${app.reference}/underwriting`, { method: 'POST', body: JSON.stringify(body) });
        const updated = await res.json();
        if (res.ok) renderKycModal(updated);
      });
    }

    document.getElementById('verifyBtn').addEventListener('click', async () => {
      const checks = {
        identity: document.getElementById('checkIdentity').checked,
        address: document.getElementById('checkAddress').checked,
        employment: document.getElementById('checkEmployment').checked,
        payoutAccount: document.getElementById('checkPayoutAccount').checked,
      };
      const note = document.getElementById('kycNote').value;
      const errorEl = document.getElementById('kycError');

      // The backend only requires that a bureau check was RECORDED, not
      // that it came back clean — that's deliberate, since the human
      // reviewer is the actual decision-maker here, not the software. But
      // the bureau box above only shows the adverse finding as a small ⚠
      // in a wall of text, which is easy to click past without really
      // registering. This stops the one-click "Verify" action from
      // silently sailing past a bad finding — it still allows proceeding
      // (that's a legitimate business call: identity/address/employment
      // can all check out while a past judgment doesn't by itself make
      // someone ineligible for a loan this small), but it makes the
      // reviewer actively confirm they saw it first.
      if (bureau.judgmentsOrDefaultsFound || bureau.creditRecordClean === false) {
        const concerns = [];
        if (bureau.judgmentsOrDefaultsFound) concerns.push('judgments/defaults were found');
        if (bureau.creditRecordClean === false) concerns.push('the credit record was not marked clean');
        const proceed = confirm(`Heads up: the recorded bureau check shows ${concerns.join(' and ')}. Verify KYC and unlock signing anyway?`);
        if (!proceed) return;
      }

      try {
        const res = await authedFetch(`/api/admin/applications/${app.reference}/kyc-decision`, {
          method: 'POST',
          body: JSON.stringify({ decision: 'verify', checks, note }),
        });
        const data = await res.json();
        if (!res.ok) { errorEl.textContent = data.error; return; }
        kycModal.style.display = 'none';
        await refresh();
      } catch {
        errorEl.textContent = 'Could not reach the server.';
      }
    });

    document.getElementById('rejectBtn').addEventListener('click', async () => {
      const note = document.getElementById('kycNote').value;
      const res = await authedFetch(`/api/admin/applications/${app.reference}/kyc-decision`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'reject', note }),
      });
      if (res.ok) {
        kycModal.style.display = 'none';
        await refresh();
      }
    });
  }

  async function viewDocument(reference, docId) {
    // Opening the window SYNCHRONOUSLY, before the async fetch below, is
    // what actually matters here — calling window.open() after an await
    // breaks the browser's "this was a direct response to a click"
    // tracking, and most browsers then silently block it as a popup with
    // no visible error at all. That silent block, not a server issue, is
    // almost certainly why "nothing happens" when clicking View.
    const win = window.open('', '_blank');
    try {
      const res = await authedFetch(`/api/admin/applications/${reference}/documents/${docId}`);
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        win.close();
        alert(data.error || 'Could not load document.');
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      win.location.href = url;
    } catch {
      win.close();
      alert('Could not load document — check your connection and try again.');
    }
  }

  // ---------------- Repayments modal ----------------
  async function openRepaymentsModal(reference) {
    kycBody.innerHTML = '<p>Loading…</p>';
    kycModal.style.display = 'flex';
    try {
      const res = await authedFetch(`/api/admin/applications`);
      const apps = await res.json();
      const app = apps.find((a) => a.reference === reference);
      if (!app) { kycBody.innerHTML = '<p>Application not found.</p>'; return; }
      await renderRepaymentsModal(app);
    } catch {
      kycBody.innerHTML = '<p>Could not load application.</p>';
    }
  }

  const STATUS_LABELS = { due: 'Due', reminder_sent: 'Reminder sent', overdue: 'Overdue', paid: 'Paid', partial: 'Partial' };

  async function renderRepaymentsModal(app) {
    const schedule = app.collections?.repaymentSchedule || [];
    const rows = schedule.map((i) => `
      <div class="kyc-doc-row">
        <span>Instalment ${i.installmentNumber} — R${i.amount.toFixed(2)} due ${new Date(i.dueDate).toLocaleDateString('en-ZA')}${i.status === 'partial' ? ` <span style="color:var(--ink-soft);font-size:11px;">(R${(i.amountPaid || 0).toFixed(2)} paid so far)</span>` : ''}</span>
        <span style="display:flex; align-items:center; gap:8px;">
          <span class="pill ${i.status === 'paid' ? 'active' : i.status === 'overdue' ? 'declined' : 'pending_kyc'}">${STATUS_LABELS[i.status] || i.status}</span>
          ${i.status !== 'paid' ? `<button class="mark-paid" data-ref="${app.reference}" data-num="${i.installmentNumber}" style="border:1px solid var(--forest);color:var(--forest);background:var(--white);border-radius:8px;padding:4px 10px;font-size:11.5px;cursor:pointer;">Mark paid in full</button>` : ''}
        </span>
      </div>
    `).join('');

    let settlementLine = '';
    if (app.status === 'active') {
      try {
        const res = await authedFetch(`/api/admin/applications/${app.reference}/settlement-figure`);
        const s = await res.json();
        if (res.ok && !s.alreadyFullySettled) {
          settlementLine = `<p style="font-size:12.5px; color:var(--ink-soft); margin-top:-6px;">Early settlement figure as of today: <strong style="color:var(--forest);">R${s.settlementAmount.toFixed(2)}</strong></p>`;
        }
      } catch {}
    }

    kycBody.innerHTML = `
      <h3 class="display" style="margin-top:0;">${app.fullName} · ${app.reference}</h3>
      <p style="color:var(--ink-soft);font-size:13px;">Repayment schedule — ${schedule.filter(i=>i.status==='paid').length} of ${schedule.length} paid</p>
      ${settlementLine}
      ${app.status === 'active' ? `
        <div class="kyc-quote-box" style="margin-bottom:12px;">
          <strong>Record a payment</strong>
          <div style="display:flex; gap:8px; margin-top:6px;">
            <input type="number" id="paymentAmountInput" placeholder="Amount received (R)" style="flex:1; padding:6px; border-radius:6px; border:1px solid rgba(22,50,26,0.2);" />
            <button class="btn-primary" id="recordPaymentBtn" style="background:var(--forest); width:auto; padding:6px 14px;">Record</button>
          </div>
          <p style="font-size:11px; color:var(--ink-soft); margin-top:6px;">Handles partial payments, overpayment, and full early settlement automatically — allocates oldest instalment first, or settles the loan if the amount covers today's settlement figure.</p>
        </div>
      ` : ''}
      <div class="kyc-docs">${rows}</div>
      <button class="btn-primary" id="closeRepaymentsBtn" style="background:transparent;color:var(--ink);border:1px solid rgba(22,50,26,0.2); margin-top:14px;">Close</button>
    `;

    document.getElementById('closeRepaymentsBtn').addEventListener('click', () => { kycModal.style.display = 'none'; });

    const recordBtn = document.getElementById('recordPaymentBtn');
    if (recordBtn) recordBtn.addEventListener('click', async () => {
      const amount = Number(document.getElementById('paymentAmountInput').value);
      if (!amount || amount <= 0) { alert('Enter a valid amount.'); return; }
      const res = await authedFetch(`/api/admin/applications/${app.reference}/record-payment`, { method: 'POST', body: JSON.stringify({ amount }) });
      const updated = await res.json();
      if (!res.ok) { alert(updated.error); return; }
      if (updated.status === 'completed') alert('Loan fully settled — customer notified.');
      await renderRepaymentsModal(updated);
      await refresh();
    });

    kycBody.querySelectorAll('.mark-paid').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm(`Mark instalment ${btn.dataset.num} as fully paid? This sends a thank-you message to the customer.`)) return;
        const res = await authedFetch(`/api/admin/applications/${btn.dataset.ref}/repayments/${btn.dataset.num}/mark-paid`, { method: 'POST' });
        const updated = await res.json();
        if (res.ok) { renderRepaymentsModal(updated); await refresh(); }
      });
    });
  }

  // ---------------- Legal / collections escalation modal ----------------
  // Mirrors the actual legal sequence: Section 129 notice -> handover to a
  // collector/attorney -> Magistrate's Court judgment -> enforcement
  // (EAO/garnishee/warrant). Khula cannot use Small Claims Court as a
  // company (Small Claims Courts Act s7(1)), and an EAO/garnishee can only
  // be pursued AFTER a judgment already exists — the UI below enforces
  // that same order, not just the backend.
  async function openLegalModal(reference) {
    kycBody.innerHTML = '<p>Loading…</p>';
    kycModal.style.display = 'flex';
    try {
      const res = await authedFetch(`/api/admin/applications`);
      const apps = await res.json();
      const app = apps.find((a) => a.reference === reference);
      if (!app) { kycBody.innerHTML = '<p>Application not found.</p>'; return; }
      renderLegalModal(app);
    } catch {
      kycBody.innerHTML = '<p>Could not load application.</p>';
    }
  }

  function renderLegalModal(app) {
    const legal = app.legal || {};
    const overdueCount = (app.collections?.repaymentSchedule || []).filter((i) => i.status === 'overdue').length;

    kycBody.innerHTML = `
      <h3 class="display" style="margin-top:0;">${app.fullName} · ${app.reference}</h3>
      <p style="color:var(--ink-soft);font-size:13px;">${overdueCount} instalment${overdueCount === 1 ? '' : 's'} overdue</p>

      <div class="kyc-quote-box">
        <strong>Step 1 — Section 129 notice</strong><br>
        ${legal.section129NoticeSent
          ? `Sent ${new Date(legal.section129SentAt).toLocaleDateString('en-ZA')}`
          : `<button class="btn-primary" id="sendSection129Btn" style="background:var(--forest); margin-top:6px;">Mark Section 129 notice as sent</button>`}
      </div>

      <div class="kyc-quote-box" style="${legal.section129NoticeSent ? '' : 'opacity:0.5;'}">
        <strong>Step 2 — Hand to collector / attorney</strong><br>
        ${legal.handedToCollector
          ? `Handed over ${new Date(legal.handedToCollectorAt).toLocaleDateString('en-ZA')}${legal.collectorReference ? ` · Ref: ${legal.collectorReference}` : ''}`
          : legal.section129NoticeSent
            ? `<input type="text" id="collectorRefInput" placeholder="Collector/attorney reference (optional)" style="width:100%; margin:6px 0; padding:6px; border-radius:6px; border:1px solid rgba(22,50,26,0.2);" /><button class="btn-primary" id="handoverBtn" style="background:var(--forest);">Mark handed over</button>`
            : `<span style="font-size:12px; color:var(--ink-soft);">Send the Section 129 notice first</span>`}
      </div>

      <div class="kyc-quote-box" style="${legal.handedToCollector ? '' : 'opacity:0.5;'}">
        <strong>Step 3 — Magistrate's Court judgment</strong><br>
        ${legal.magistratesCourtJudgment
          ? `Recorded ${new Date(legal.judgmentDate).toLocaleDateString('en-ZA')}${legal.judgmentReference ? ` · Ref: ${legal.judgmentReference}` : ''}`
          : legal.handedToCollector
            ? `<input type="text" id="judgmentRefInput" placeholder="Case/judgment reference" style="width:100%; margin:6px 0; padding:6px; border-radius:6px; border:1px solid rgba(22,50,26,0.2);" /><button class="btn-primary" id="judgmentBtn" style="background:var(--forest);">Record judgment</button>`
            : `<span style="font-size:12px; color:var(--ink-soft);">Hand this case to a collector/attorney first</span>`}
      </div>

      <div class="kyc-quote-box" style="${legal.magistratesCourtJudgment ? '' : 'opacity:0.5;'}">
        <strong>Step 4 — Enforcement</strong><br>
        ${legal.enforcementMechanism
          ? `${legal.enforcementMechanism.toUpperCase()} initiated ${new Date(legal.enforcementInitiatedAt).toLocaleDateString('en-ZA')}`
          : legal.magistratesCourtJudgment
            ? `<select id="enforcementSelect" style="width:100%; margin:6px 0; padding:6px; border-radius:6px; border:1px solid rgba(22,50,26,0.2);">
                <option value="eao">Emoluments Attachment Order (salary)</option>
                <option value="garnishee">Garnishee order (bank funds)</option>
                <option value="warrant_of_execution">Warrant of execution (movable property)</option>
              </select><button class="btn-primary" id="enforcementBtn" style="background:var(--danger);">Initiate enforcement</button>`
            : `<span style="font-size:12px; color:var(--ink-soft);">Record a judgment first — an EAO/garnishee cannot be applied for before one exists</span>`}
      </div>

      <button class="btn-primary" id="closeLegalBtn" style="background:transparent;color:var(--ink);border:1px solid rgba(22,50,26,0.2); margin-top:10px;">Close</button>
    `;

    document.getElementById('closeLegalBtn').addEventListener('click', () => { kycModal.style.display = 'none'; });

    const s129Btn = document.getElementById('sendSection129Btn');
    if (s129Btn) s129Btn.addEventListener('click', async () => {
      const res = await authedFetch(`/api/admin/applications/${app.reference}/legal/section129`, { method: 'POST' });
      const updated = await res.json();
      if (res.ok) { renderLegalModal(updated); await refresh(); }
    });

    const handoverBtn = document.getElementById('handoverBtn');
    if (handoverBtn) handoverBtn.addEventListener('click', async () => {
      const collectorReference = document.getElementById('collectorRefInput').value;
      const res = await authedFetch(`/api/admin/applications/${app.reference}/legal/handover`, { method: 'POST', body: JSON.stringify({ collectorReference }) });
      const updated = await res.json();
      if (res.ok) { renderLegalModal(updated); await refresh(); }
    });

    const judgmentBtn = document.getElementById('judgmentBtn');
    if (judgmentBtn) judgmentBtn.addEventListener('click', async () => {
      const judgmentReference = document.getElementById('judgmentRefInput').value;
      const res = await authedFetch(`/api/admin/applications/${app.reference}/legal/judgment`, { method: 'POST', body: JSON.stringify({ judgmentReference }) });
      const updated = await res.json();
      if (res.ok) { renderLegalModal(updated); await refresh(); }
    });

    const enforcementBtn = document.getElementById('enforcementBtn');
    if (enforcementBtn) enforcementBtn.addEventListener('click', async () => {
      const mechanism = document.getElementById('enforcementSelect').value;
      if (!confirm(`Initiate ${mechanism} enforcement? This should only be done after real legal proceedings, not as a routine step.`)) return;
      const res = await authedFetch(`/api/admin/applications/${app.reference}/legal/enforcement`, { method: 'POST', body: JSON.stringify({ mechanism }) });
      const updated = await res.json();
      if (res.ok) { renderLegalModal(updated); await refresh(); }
    });
  }

  // ---------------- Notifications modal ----------------
  async function openNotifyModal(reference) {
    kycBody.innerHTML = '<p>Loading…</p>';
    kycModal.style.display = 'flex';
    try {
      const res = await authedFetch(`/api/admin/applications`);
      const apps = await res.json();
      const app = apps.find((a) => a.reference === reference);
      if (!app) { kycBody.innerHTML = '<p>Application not found.</p>'; return; }
      renderNotifyModal(app);
    } catch {
      kycBody.innerHTML = '<p>Could not load application.</p>';
    }
  }

  const NOTIFICATION_TYPE_LABELS = {
    upcoming_reminder: 'Upcoming payment reminder',
    overdue_notice: 'Overdue notice',
    repeat_overdue_reminder: 'Follow-up overdue reminder',
    thank_you: 'Payment received',
    disbursement_confirmation: 'Funds disbursed',
    mandate_declined: 'Mandate declined',
    settlement_confirmation: 'Early settlement confirmed',
    custom: 'Custom message',
    balance_summary: 'Balance summary',
  };

  function renderNotifyModal(app) {
    const history = [...(app.notificationHistory || [])].sort((a, b) => new Date(b.sentAt) - new Date(a.sentAt));

    const historyRows = history.length
      ? history.map((n) => `
          <div class="kyc-doc-row" style="align-items:flex-start; flex-direction:column; gap:4px;">
            <div style="display:flex; justify-content:space-between; width:100%;">
              <strong style="font-size:12.5px;">${NOTIFICATION_TYPE_LABELS[n.type] || n.type}</strong>
              <span style="font-size:11px; color:var(--ink-soft);">${new Date(n.sentAt).toLocaleString('en-ZA')} · ${n.sentBy === 'system' ? 'automated' : n.sentBy}${n.delivered === false ? ' · <span style="color:var(--danger);">failed</span>' : ''}</span>
            </div>
            <p style="font-size:12px; color:var(--ink-soft); white-space:pre-wrap; margin:0;">${n.message}</p>
          </div>
        `).join('')
      : '<p style="color:var(--ink-soft); font-size:13px;">No notifications sent yet.</p>';

    kycBody.innerHTML = `
      <h3 class="display" style="margin-top:0;">${app.fullName} · ${app.reference}</h3>

      <div class="kyc-quote-box" style="margin-bottom:8px;">
        <strong>Send a custom message</strong>
        <textarea id="customMessageInput" rows="3" style="width:100%; margin-top:6px; padding:8px; border-radius:6px; border:1px solid rgba(22,50,26,0.2); font-family:inherit; font-size:13px;" placeholder="Type anything — this goes straight to the customer on WhatsApp."></textarea>
        <button class="btn-primary" id="sendCustomBtn" style="background:var(--forest); margin-top:6px; width:auto; padding:7px 16px;">Send</button>
      </div>

      ${app.status === 'active' ? `
        <button class="btn-primary" id="sendBalanceSummaryBtn" style="background:var(--gold); color:var(--forest-deep); margin-bottom:14px;">Send balance summary</button>
      ` : ''}

      <h4 style="margin-bottom:8px;">Notification history</h4>
      <div class="kyc-docs" style="max-height:280px; overflow-y:auto;">${historyRows}</div>

      <button class="btn-primary" id="closeNotifyBtn" style="background:transparent;color:var(--ink);border:1px solid rgba(22,50,26,0.2); margin-top:14px;">Close</button>
    `;

    document.getElementById('closeNotifyBtn').addEventListener('click', () => { kycModal.style.display = 'none'; });

    document.getElementById('sendCustomBtn').addEventListener('click', async () => {
      const message = document.getElementById('customMessageInput').value.trim();
      if (!message) { alert('Type a message first.'); return; }
      const res = await authedFetch(`/api/admin/applications/${app.reference}/notifications/send`, { method: 'POST', body: JSON.stringify({ message }) });
      const data = await res.json();
      if (!res.ok) { alert(data.error); return; }
      const refreshed = await (await authedFetch(`/api/admin/applications`)).json();
      renderNotifyModal(refreshed.find((a) => a.reference === app.reference));
    });

    const balanceBtn = document.getElementById('sendBalanceSummaryBtn');
    if (balanceBtn) balanceBtn.addEventListener('click', async () => {
      const res = await authedFetch(`/api/admin/applications/${app.reference}/notifications/send-balance-summary`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) { alert(data.error); return; }
      const refreshed = await (await authedFetch(`/api/admin/applications`)).json();
      renderNotifyModal(refreshed.find((a) => a.reference === app.reference));
    });
  }

  function showDashboard() {
    loginView.style.display = 'none';
    dashboardView.style.display = 'block';
    refresh();
  }

  loginBtn.addEventListener('click', login);
  statusFilter.addEventListener('change', loadApplications);

  if (token) {
    document.getElementById('adminEmailLabel').textContent = 'Session restored';
    showDashboard();
  }
})();
