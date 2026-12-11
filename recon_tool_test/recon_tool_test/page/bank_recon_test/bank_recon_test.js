frappe.provide("recon_tool_test");

frappe.pages["bank-recon-test"].on_page_load = function (wrapper) {
	const page = frappe.ui.make_app_page({
		parent: wrapper,
		title: __("Banking"),
		single_column: true,
	});
	wrapper.rtt = new recon_tool_test.Workspace(wrapper, page);
};

frappe.pages["bank-recon-test"].on_page_show = function (wrapper) {
	if (wrapper.rtt && wrapper.rtt.ready) wrapper.rtt.refresh_summary();
};

(() => {
	const API = "recon_tool_test.api.recon.";
	const PREF_KEY = "rtt_prefs_v1";
	const RULE_KEY = "rtt_entry_rules_v1";
	const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
	const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
	const STRICTNESS = { strict: 95, normal: 86, relaxed: 75 };
	// engine score: exact amount 40, same date 22 / within 3 days 16, reference 24, party 12 ...
	// below 55 (e.g. same amount but weeks apart) a candidate is not worth offering as a match
	const POSSIBLE = 55;
	const BANK_CHARGE_HINT = /\b(CHARGES?|CHGS|CHRGS?|COMMISSION|FEES?|SMS ALERT|INTEREST|INT\.?\s?(?:CR|DR|PD|COLL)|TDS|GST|PENALTY|AMC|MIN(?:IMUM)? BAL)\b/;
	const IFSC = /^[A-Z]{4}0[A-Z0-9]{6}$/;
	const UPI_HANDLE = /^(OK[A-Z]+|YBL|IBL|AXL|APL|PAYTM|UPI)$/; // name@okaxis is not Axis Finance
	const KINDS = ["payment", "journal", "transfer", "loan"];
	const KIND_KEY = { payment: "P", journal: "J", transfer: "T", loan: "L" };
	const CODE_KIND = { KeyP: "payment", KeyJ: "journal", KeyT: "transfer", KeyL: "loan" };
	const ENTRY_TYPES = ["Journal Entry", "Bank Entry", "Contra Entry"];
	// words in a narration that say nothing about who or what the line is for
	const NOISE = new Set([
		"TO", "BY", "THE", "FROM", "FOR", "AND", "INB", "NEFT", "IMPS", "RTGS", "UPI", "UTR", "REF", "NO",
		"TRANSFER", "TRF", "CHQ", "CLG", "DR", "CR", "SBIN", "HDFC", "ICIC", "UTIB", "KKBK", "FDRL", "PUNB",
		"BARB", "CNRB", "UBIN", "IDIB", "YESB", "INDB", "IOBA", "MAHB", "OKAXIS", "OKSBI", "OKHDFCBANK",
		"OKICICI", "YBL", "PAYTM", "PAYMENT",
	]);
	const TEMPLATE_NOISE = new Set(["LTD", "LIMITED", "PVT", "PRIVATE", "FINANCE", "FIN", "TERM", "LOAN", "BANK", "THE", "AND", "BUSINESS", "SME", "GST", "EMI"]);
	// loan EMIs come as "NACH DR ...", "ACHDR/LENDERNAME/...", "ECS ...", "... EMI ..."
	const LOAN_HINT = /\b(EMI|LOAN|N?ACH(?:DR|D|DEBIT)?|ECS|INSTAL\w*|FINANCE|FINCORP|TERM)\b/;

	const call = (method, args = {}, opts = {}) =>
		new Promise((resolve, reject) => {
			let settled = false;
			frappe.call({
				method: API + method,
				args,
				freeze: !!opts.freeze,
				freeze_message: opts.freeze,
				callback: (r) => {
					settled = true;
					resolve(r ? r.message : undefined);
				},
				error: (r) => {
					settled = true;
					reject(r || new Error(method));
				},
				always: () => {
					if (!settled) {
						settled = true;
						reject(new Error(method));
					}
				},
			});
		});
	const noop = () => {};
	// a reconciliation that left part of the bank line open (reconcile_transaction says is_reconciled: false)
	const is_partial = (rec) => !!(rec && rec.is_reconciled === false);
	const busy = ($btn, promise) => {
		$btn.prop("disabled", true).addClass("rtt-busy");
		return promise.finally(() => $btn.prop("disabled", false).removeClass("rtt-busy"));
	};

	const esc = (v) => frappe.utils.escape_html(v == null ? "" : String(v));
	const pad = (n) => String(n).padStart(2, "0");
	const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
	const parse = (s) => {
		const [y, m, d] = String(s).slice(0, 10).split("-").map(Number);
		return new Date(y, m - 1, d);
	};
	const add_days = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
	const month_start = (d) => new Date(d.getFullYear(), d.getMonth(), 1);
	const month_end = (d) => new Date(d.getFullYear(), d.getMonth() + 1, 0);
	const today = () => {
		const t = new Date();
		return new Date(t.getFullYear(), t.getMonth(), t.getDate());
	};
	const user_date = (s) => (s ? frappe.datetime.str_to_user(String(s).slice(0, 10)) : "");
	const short = (d) => `${d.getDate()} ${MONTHS[d.getMonth()]} ${String(d.getFullYear()).slice(2)}`;
	const pnum = (s) => flt(String(s == null ? "" : s).replace(/[^0-9.\-]/g, ""));
	const words = (s) =>
		String(s || "")
			.toUpperCase()
			.replace(/[^A-Z0-9& ]+/g, " ")
			.split(/\s+/)
			.filter(Boolean);
	const link = (doctype, name) =>
		`<a href="${frappe.utils.get_form_link(doctype, name)}" target="_blank" class="rtt-link">${esc(name)}</a>`;
	const field = (label, inner, cls = "") => `<div class="rtt-field ${cls}"><label class="rtt-flabel">${label}</label>${inner}</div>`;
	const kind_label = (k) => ({ payment: __("Payment"), journal: __("Journal"), transfer: __("Transfer"), loan: __("Loan") })[k];
	const doc_label = (dt) => ({ "Payment Entry": __("Payment"), "Journal Entry": __("Journal") })[dt] || __(dt);

	const svg = (body, cls = "") => `<svg viewBox="0 0 16 16" class="rtt-ico ${cls}" aria-hidden="true">${body}</svg>`;
	const ICON = {
		ok: svg(`<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="m5 8.2 2 2 4-4.4" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`, "rtt-ok"),
		no: svg(`<circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="m6 6 4 4m0-4-4 4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>`, "rtt-no"),
		dot: svg(`<circle cx="8" cy="8" r="3.5" fill="currentColor"/>`, "rtt-dot"),
		bank: svg(`<path d="M2 6h12L8 2.5zM3 7v5m3.3-5v5m3.4-5v5M13 7v5M2 13.5h12" fill="none" stroke="currentColor" stroke-width="1.3"/>`),
		history: svg(`<path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9M2.5 2.5v2.6h2.6M8 5v3.2l2.2 1.4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>`),
		gear: svg(`<path d="M6.9 1.5h2.2l.4 1.8 1.3.6 1.6-1 1.5 1.5-1 1.6.6 1.3 1.8.4v2.2l-1.8.4-.6 1.3 1 1.6-1.5 1.5-1.6-1-1.3.6-.4 1.8H6.9l-.4-1.8-1.3-.6-1.6 1-1.5-1.5 1-1.6-.6-1.3-1.8-.4V6.9l1.8-.4.6-1.3-1-1.6 1.5-1.5 1.6 1 1.3-.6z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><circle cx="8" cy="8" r="2.1" fill="none" stroke="currentColor" stroke-width="1.2"/>`),
		down: svg(`<path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`),
		left: svg(`<path d="m10 3.5-4.5 4.5 4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`),
		right: svg(`<path d="m6 3.5 4.5 4.5-4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`),
		bolt: svg(`<path d="M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z" fill="currentColor"/>`),
		upload: svg(`<path d="M8 10.5V2.5m-3 3 3-3 3 3M2.5 10v3.5h11V10" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>`),
		user: svg(`<circle cx="8" cy="5.5" r="2.8" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M2.8 14c.6-2.8 2.7-4.2 5.2-4.2s4.6 1.4 5.2 4.2" fill="none" stroke="currentColor" stroke-width="1.3"/>`),
		search: svg(`<circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="m10.5 10.5 3 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>`),
		key: svg(`<rect x="1.5" y="4" width="13" height="8.5" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M4 6.8h1m2 0h1m2 0h1M4 9.6h1m6 0h1M6.6 9.6h2.8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>`),
		x: svg(`<path d="m4.5 4.5 7 7m0-7-7 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>`),
		plus: svg(`<path d="M8 3.5v9M3.5 8h9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>`),
		arrow: svg(`<path d="M3 8h9.5M9 4.5 12.5 8 9 11.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>`),
		dout: svg(`<path d="M4.5 11.5 11.5 4.5M6 4.5h5.5V10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`),
		din: svg(`<path d="M11.5 4.5 4.5 11.5M10 11.5H4.5V6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`),
		cal: svg(`<rect x="2" y="3" width="12" height="11" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M2 6.5h12M5.2 1.8v2.4m5.6-2.4v2.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>`),
		cash: svg(`<rect x="1.5" y="4" width="13" height="8.5" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="8" cy="8.25" r="1.9" fill="none" stroke="currentColor" stroke-width="1.3"/>`),
		doc: svg(`<path d="M4 1.8h5.5L12.5 5v9.2H4z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M6 8h4.5M6 10.6h4.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>`),
		swap: svg(`<path d="M2.5 5.5h10M10 3l2.5 2.5L10 8M13.5 10.5h-10M6 8l-2.5 2.5L6 13" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>`),
		pct: svg(`<circle cx="5" cy="5" r="1.8" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="11" cy="11" r="1.8" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="m12.2 3.8-8.4 8.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>`),
		clip: svg(`<path d="M10.5 5.2 6 9.7a1.4 1.4 0 0 0 2 2l4.9-4.9a2.8 2.8 0 0 0-4-4L4 7.7a4.2 4.2 0 0 0 6 6l4-4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>`),
		// v16 Banking: money in points down-right (green), money out up-right (red)
		din2: svg(`<path d="M4.5 4.5 11.5 11.5M11.5 6v5.5H6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`),
		shuffle: svg(`<path d="M2 4.5h2.4c3.6 0 3.6 7 7.2 7H14M12 9.5l2 2-2 2M2 11.5h2.4c1.4 0 2.2-1.1 2.9-2.4M9.1 6.9c.7-1.3 1.5-2.4 2.9-2.4H14M12 2.5l2 2-2 2" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>`),
		receipt: svg(`<path d="M3.5 1.8h9v12.4l-1.5-1-1.5 1-1.5-1-1.5 1-1.5-1-1.5 1z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M5.8 5.5h4.4M5.8 8h4.4M5.8 10.5h2.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>`),
		list: svg(`<path d="M5.5 4h8M5.5 8h8M5.5 12h8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="2.6" cy="4" r=".9" fill="currentColor"/><circle cx="2.6" cy="8" r=".9" fill="currentColor"/><circle cx="2.6" cy="12" r=".9" fill="currentColor"/>`),
		checko: svg(`<circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="m5.4 8.2 1.8 1.8 3.5-3.8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>`),
		warn: svg(`<path d="M8 2 14.5 13.5h-13z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M8 6.3v3.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="8" cy="11.6" r=".85" fill="currentColor"/>`),
		inout: svg(`<path d="M5 13V3M2.5 5.5 5 3l2.5 2.5M11 3v10M8.5 10.5 11 13l2.5-2.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>`),
		info: svg(`<circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M8 7.3v3.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8" cy="5.1" r=".8" fill="currentColor"/>`),
		edit: svg(`<path d="M11 2.5 13.5 5 6 12.5l-3 .5.5-3zM9.5 4l2.5 2.5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>`),
	};
	const currency_symbol = (currency) => {
		try {
			return (typeof get_currency_symbol === "function" && get_currency_symbol(currency)) || "";
		} catch (e) {
			return "";
		}
	};
	const AVATAR_COLORS = ["#2563eb", "#0f766e", "#7c3aed", "#c2410c", "#be123c", "#0369a1", "#4d7c0f", "#a16207"];
	// the five tabs of ERPNext v16 Banking
	const TABS = () => [
		["match", __("Match and Reconcile"), ICON.shuffle],
		["statement", __("Reconciliation Statement"), ICON.receipt],
		["transactions", __("Transactions"), ICON.list],
		["clearance", __("Clearance Summary"), ICON.checko],
		["incorrect", __("Incorrectly Cleared"), ICON.warn],
	];
	const bank_avatar = (a) => {
		const bank = a.bank || a.account_name || a.name || "";
		const color = AVATAR_COLORS[Math.abs([...bank].reduce((s, c) => s + c.charCodeAt(0), 0)) % AVATAR_COLORS.length];
		const initials = bank
			.split(/\s+/)
			.filter((w) => w.length > 2 || /^[A-Z]{2,}$/.test(w))
			.slice(0, 3)
			.map((w) => w[0])
			.join("")
			.toUpperCase();
		return `<span class="rtt-avatar" style="background:${color}">${esc(initials || "B")}</span>`;
	};
	// the create dialogs, named as in ERPNext v16 Banking
	const ENTRY_META = () => ({
		payment: { title: __("Record Payment"), sub: __("Record a payment entry against a customer or supplier"), submit: __("Submit") },
		journal: { title: __("Bank Entry"), sub: __("Record a journal entry for expenses, income or split transactions."), submit: __("Submit") },
		transfer: { title: __("Transfer"), sub: __("Record an internal transfer to another of your bank accounts."), submit: __("Transfer") },
		loan: { title: __("Loan EMI"), sub: __("Record a loan EMI: principal to the loan account, interest to the interest account."), submit: __("Submit") },
	});
	const kind_title = (k) => ENTRY_META()[k].title;
	const kind_sub = (k) =>
		({
			payment: __("Against a customer or supplier, settles their invoices"),
			journal: __("Expenses, income, bank charges or a split"),
			transfer: __("To or from another of your bank accounts"),
			loan: __("Principal and interest from a loan template"),
		})[k];
	const KIND_ICON = { payment: ICON.cash, journal: ICON.doc, transfer: ICON.swap, loan: ICON.pct };
	const req = (label) => `${label} <i class="rtt-req">*</i>`;
	const ordinal = (n) => {
		const v = n % 100;
		return n + (["th", "st", "nd", "rd"][(v - 20) % 10] || ["th", "st", "nd", "rd"][v] || "th");
	};
	const long_date = (str) => {
		if (!str) return "";
		const d = parse(str);
		return `${ordinal(d.getDate())} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
	};

	class Workspace {
		constructor(wrapper, page) {
			this.wrapper = wrapper;
			this.page = page;
			this.seq = 0;
			this.$root = $(`<div class="rtt"></div>`).appendTo(page.main);
			const prefs = this.load_prefs();
			this.settings = Object.assign({ strictness: "normal", include_transfers: 1, invoice_payments: 0 }, prefs.settings || {});
			this.state = {
				company: prefs.company,
				account: prefs.account,
				from: prefs.from,
				to: prefs.to,
				tab: "match",
				status: "unreconciled",
				search: "",
				amount: "",
				direction: "all",
				txns: [],
				counts: { unreconciled: 0, reconciled: 0, all: 0 },
				best: {},
				selected: null,
				candidates: [],
				cand_checked: new Set(),
				cand_filter: "all",
				ptab: "match",
				ptab_auto: true,
				kind: null,
				activity: [],
				start: 0,
				has_more: false,
			};
			this.page.set_secondary_action(__("Import Statement"), () => this.open_import(), "upload");
			this.page.set_primary_action(__("Auto Reconcile"), () => this.auto_reconcile(), "check");
			this.init();
		}

		get threshold() {
			return STRICTNESS[this.settings.strictness] || 86;
		}

		// ------------------------------------------------------------ prefs
		load_prefs() {
			try {
				return JSON.parse(localStorage.getItem(PREF_KEY) || "{}");
			} catch (e) {
				return {};
			}
		}
		save_prefs() {
			const { company, account, from, to } = this.state;
			try {
				localStorage.setItem(PREF_KEY, JSON.stringify({ company, account, from, to, settings: this.settings }));
			} catch (e) {
				// storage unavailable (private mode): preferences are just not remembered
			}
		}

		// ------------------------------------------------------------ init
		async init() {
			this.$root.html(`<div class="rtt-loading">${__("Loading bank accounts…")}</div>`);
			const data = await call("get_init_data", { company: this.state.company }).catch(() => null);
			if (!data) {
				this.$root.html(this.empty_html(__("Could not load bank accounts"), __("Please reload the page.")));
				return;
			}
			this.apply_init(data);
			if (!this.state.from || !this.state.to) {
				const fy = this.fiscal_years[0];
				this.state.from = fy ? fy.from : ymd(month_start(today()));
				this.state.to = ymd(today());
			}
			this.render_shell();
			this.bind();
			this.ready = true;
			this.set_accounts();
		}

		apply_init(d) {
			this.init_data = d;
			this.state.company = d.company;
			this.fiscal_years = d.fiscal_years || [];
			this.modes = d.modes || [];
			this.templates = d.templates || [];
			this.cost_center = d.cost_center || "";
		}

		set_accounts() {
			const accounts = (this.init_data.accounts || []).filter((a) => a.company === this.state.company);
			this.accounts = accounts;
			if (!accounts.find((a) => a.name === this.state.account)) {
				const with_open = accounts.find((a) => a.open_count);
				this.state.account = (with_open || accounts[0] || {}).name;
			}
			this.render_accounts();
			if (!this.state.account) {
				this.$body.html(this.empty_html(__("No company bank accounts"), __("Create a Bank Account with 'Is Company Account' ticked to start.")));
				return;
			}
			this.reload();
		}

		get account() {
			return (this.accounts || []).find((a) => a.name === this.state.account) || {};
		}
		money(v) {
			return format_currency(flt(v), this.account.currency || frappe.boot.sysdefaults.currency);
		}
		num(v) {
			return format_number(flt(v), null, 2);
		}

		reload() {
			this.save_prefs();
			this.state.selected = null;
			this.state.best = {};
			this.refresh_summary();
			this.render_tab();
		}

		// ------------------------------------------------------------ shell
		render_shell() {
			const companies = this.init_data.companies || [];
			this.$root.html(`
				<div class="rtt-top">
					${
						companies.length > 1
							? `<label class="rtt-company" title="${__("Company")}">${ICON.bank}<select class="rtt-company-select">${companies
									.map((c) => `<option ${c === this.state.company ? "selected" : ""}>${esc(c)}</option>`)
									.join("")}</select></label>`
							: `<span class="rtt-company">${ICON.bank}<b>${esc(this.state.company || "")}</b></span>`
					}
					<div class="rtt-grow"></div>
					<div class="rtt-anchor">
						<button class="rtt-iconbtn" data-act="settings" title="${__("Settings")}">${ICON.gear}</button>
						<div class="rtt-pop rtt-settings-pop hidden"></div>
					</div>
					<button class="rtt-iconbtn" data-act="activity" title="${__("Reconciled in this session")}">${ICON.history}<span class="rtt-badge-dot hidden"></span></button>
					<div class="rtt-dr">
						<button class="rtt-dr-preset" data-act="presets"><span class="rtt-dr-preset-label">${__("Date Range")}</span>${ICON.down}</button>
						<input class="rtt-dr-input" spellcheck="false" autocomplete="off" title="${esc(__("Click to pick dates, or type a range like 01-04-2026 - 30-06-2026, Last 30 days, Q1 or May 2026"))}">
						<div class="rtt-pop rtt-preset-pop hidden"></div>
						<div class="rtt-pop rtt-cal-pop hidden"></div>
					</div>
				</div>
				<div class="rtt-head">
					<div class="rtt-head-main">
						<div class="rtt-accounts"></div>
						<div class="rtt-tabs">
							${TABS()
								.map(([k, l, ico]) => `<button class="rtt-tab ${k === this.state.tab ? "active" : ""}" data-tab="${k}">${ico}<span>${l}</span></button>`)
								.join("")}
							<div class="rtt-grow"></div>
							<div class="rtt-anchor">
								<button class="rtt-linkbtn" data-act="keys">${ICON.key} ${__("Shortcuts")}</button>
								<div class="rtt-pop rtt-keys-pop hidden"></div>
							</div>
						</div>
					</div>
					<aside class="rtt-summary"></aside>
				</div>
				<div class="rtt-body"></div>
				<div class="rtt-toasts"></div>
				<div class="rtt-drawer hidden"></div>
			`);
			this.$body = this.$root.find(".rtt-body");
			this.update_range_label();
		}

		update_range_label() {
			this.$root.find(".rtt-dr-input").val(`${user_date(this.state.from)} - ${user_date(this.state.to)}`);
			const p = this.all_presets().find((x) => ymd(x.from) === this.state.from && ymd(x.to) === this.state.to);
			this.$root.find(".rtt-dr-preset-label").text(p ? p.label : __("Date Range"));
		}

		bind() {
			const $r = this.$root;
			$r.on("change", ".rtt-company-select", (e) => {
				this.state.company = e.target.value;
				call("get_init_data", { company: this.state.company })
					.then((d) => {
						this.apply_init(d);
						this.set_accounts();
					})
					.catch(noop);
			});
			$r.on("click", ".rtt-acct", (e) => {
				const name = $(e.currentTarget).attr("data-name");
				if (name === this.state.account) return;
				this.state.account = name;
				this.render_accounts();
				this.reload();
			});
			$r.on("click", ".rtt-tab", (e) => this.set_tab($(e.currentTarget).data("tab")));
			$r.on("click", "[data-act=presets]", (e) => {
				e.stopPropagation();
				this.toggle_pop("preset");
			});
			$r.on("click", "[data-act=settings]", (e) => {
				e.stopPropagation();
				this.toggle_pop("settings");
			});
			$r.on("click", "[data-act=keys]", (e) => {
				e.stopPropagation();
				this.toggle_pop("keys");
			});
			$r.on("click", "[data-act=activity]", () => this.toggle_activity());
			$r.on("click", "[data-act=set-statement]", () => this.set_statement_balance());

			// date range: presets, typed range, two-month calendar
			$r.on("click", ".rtt-preset", (e) => {
				const $b = $(e.currentTarget);
				this.apply_range(parse($b.attr("data-from")), parse($b.attr("data-to")));
			});
			$r.on("mousedown focus", ".rtt-dr-input", () => this.open_calendar());
			$r.on("keydown", ".rtt-dr-input", (e) => {
				if (e.key === "Enter") {
					e.preventDefault();
					this.apply_typed_range(e.target.value);
				} else if (e.key === "Escape") {
					this.close_pops();
					this.update_range_label();
					e.target.blur();
				}
			});
			$r.on("click", ".rtt-cal-nav", (e) => {
				const v = this.cal.view;
				this.cal.view = new Date(v.getFullYear(), v.getMonth() + Number($(e.currentTarget).attr("data-nav")), 1);
				this.render_calendar();
			});
			$r.on("change", ".rtt-cal-sel", (e) => {
				const side = Number($(e.target).attr("data-side"));
				const val = Number(e.target.value);
				const v = this.cal.view;
				const shown = new Date(v.getFullYear(), v.getMonth() + side, 1);
				const target = $(e.target).attr("data-part") === "m" ? new Date(shown.getFullYear(), val, 1) : new Date(val, shown.getMonth(), 1);
				this.cal.view = new Date(target.getFullYear(), target.getMonth() - side, 1);
				this.render_calendar();
			});
			$r.on("click", ".rtt-d", (e) => this.pick_day($(e.currentTarget).attr("data-d")));
			$r.on("mouseenter", ".rtt-d", (e) => {
				if (!this.cal || !this.cal.picking) return;
				this.cal.hover = parse($(e.currentTarget).attr("data-d"));
				this.paint_range();
			});

			// settings
			$r.on("click", "[data-strict]", (e) => {
				this.settings.strictness = $(e.currentTarget).attr("data-strict");
				this.settings_changed();
			});
			$r.on("change", "[data-set]", (e) => {
				this.settings[$(e.target).attr("data-set")] = e.target.checked ? 1 : 0;
				this.settings_changed();
			});
			$r.on("click", "[data-act=clear-rules]", () => {
				try {
					localStorage.removeItem(RULE_KEY);
				} catch (e) {
					// nothing stored
				}
				this.render_settings();
				frappe.show_alert({ message: __("Remembered entries cleared"), indicator: "green" });
			});

			$(document)
				.off("mousedown.rtt")
				.on("mousedown.rtt", (e) => {
					if (!$(e.target).closest(".rtt-pop, .rtt-dr, [data-act=settings], [data-act=keys]").length) this.close_pops(true);
				});
			$(document)
				.off("keydown.rtt")
				.on("keydown.rtt", (e) => this.on_key(e));
			$(document)
				.off("keyup.rtt")
				.on("keyup.rtt", (e) => {
					if (e.key === "Alt") this.$root.removeClass("rtt-alt");
				});
			$(window)
				.off("blur.rtt")
				.on("blur.rtt", () => this.$root.removeClass("rtt-alt"));
		}

		set_tab(tab) {
			this.close_pops();
			this.state.tab = tab;
			this.$root.find(".rtt-tab").removeClass("active").filter(`[data-tab=${tab}]`).addClass("active");
			this.render_tab();
		}

		// ------------------------------------------------------------ popovers
		toggle_pop(name) {
			const $pop = this.$root.find(`.rtt-${name}-pop`);
			const opening = $pop.hasClass("hidden");
			this.close_pops(true);
			if (!opening) return;
			if (name === "preset") this.render_presets();
			if (name === "settings") this.render_settings();
			if (name === "keys") this.render_keys();
			$pop.removeClass("hidden");
		}

		close_pops(reset_label) {
			const was_picking = this.cal && this.cal.picking;
			this.$root.find(".rtt-pop").addClass("hidden");
			this.cal = null;
			if (reset_label && was_picking) this.update_range_label();
		}

		render_settings() {
			const s = this.settings;
			let rules = 0;
			try {
				rules = Object.keys(JSON.parse(localStorage.getItem(RULE_KEY) || "{}")).length;
			} catch (e) {
				rules = 0;
			}
			const seg = [
				["strict", __("Strict")],
				["normal", __("Normal")],
				["relaxed", __("Relaxed")],
			];
			this.$root.find(".rtt-settings-pop").html(`
				<div class="rtt-pop-title">${__("Auto Reconcile")}</div>
				<div class="rtt-set-label">${__("How sure must a match be before it is linked automatically?")}</div>
				<div class="rtt-seg">${seg
					.map(([k, l]) => `<button class="${s.strictness === k ? "active" : ""}" data-strict="${k}">${l}</button>`)
					.join("")}</div>
				<label class="rtt-check-row"><input type="checkbox" data-set="include_transfers" ${s.include_transfers ? "checked" : ""}>
					<span>${__("Pair transfers between our own bank accounts")}</span></label>
				<label class="rtt-check-row"><input type="checkbox" data-set="invoice_payments" ${s.invoice_payments ? "checked" : ""}>
					<span>${__("Create the payment when a bank line exactly matches one open invoice")}
					<small>${__("The Payment Entry is submitted and linked to the invoice and the bank line.")}</small></span></label>
				<div class="rtt-pop-title">${__("Remembered entries")}</div>
				<div class="rtt-set-row"><span>${__("{0} narrations remembered on this computer", [rules])}</span>
					<button class="btn btn-xs btn-default" data-act="clear-rules" ${rules ? "" : "disabled"}>${__("Clear")}</button></div>`);
		}

		settings_changed() {
			this.save_prefs();
			this.render_settings();
			if (this.state.tab === "match") {
				this.state.best = {};
				this.load_txns();
			}
		}

		render_keys() {
			const row = (keys, label) => `<div class="rtt-keyrow"><span>${keys.map((k) => `<kbd>${k}</kbd>`).join(" + ")}</span><span>${label}</span></div>`;
			this.$root.find(".rtt-keys-pop").html(`
				<div class="rtt-pop-title">${__("Keyboard shortcuts")}</div>
				${row(["Alt", "P"], __("Record Payment for the selected bank line"))}
				${row(["Alt", "J"], __("Bank Entry (journal)"))}
				${row(["Alt", "T"], __("Transfer between own accounts"))}
				${row(["Alt", "L"], __("Loan EMI"))}
				${row(["Ctrl", "Enter"], __("Submit the open entry"))}
				${row(["↑"], __("Previous bank line"))}
				${row(["↓"], __("Next bank line"))}
				${row(["Enter"], __("Accept the best match"))}
				${row(["/"], __("Search bank lines"))}
				${row(["Ctrl", "P"], __("Print the statement (Reconciliation Statement tab)"))}
				<div class="rtt-muted rtt-small rtt-keys-note">${__("Hold Alt to see the letters on the buttons.")}</div>`);
		}

		// ------------------------------------------------------------ date range
		range_presets() {
			const t = today();
			const week_start = add_days(t, -t.getDay());
			const q0 = new Date(t.getFullYear(), Math.floor(t.getMonth() / 3) * 3, 1);
			const last_month = new Date(t.getFullYear(), t.getMonth() - 1, 1);
			const [fy, pfy] = this.fiscal_years || [];
			return [
				{ label: __("Today"), from: t, to: t },
				{ label: __("This Week"), from: week_start, to: add_days(week_start, 6) },
				{ label: __("Last Week"), from: add_days(week_start, -7), to: add_days(week_start, -1) },
				{ label: __("This Month"), from: month_start(t), to: month_end(t) },
				{ label: __("Last Month"), from: last_month, to: month_end(last_month) },
				{ label: __("This Quarter"), from: q0, to: new Date(q0.getFullYear(), q0.getMonth() + 3, 0) },
				{ label: __("Last Quarter"), from: new Date(q0.getFullYear(), q0.getMonth() - 3, 1), to: new Date(q0.getFullYear(), q0.getMonth(), 0) },
				fy && { label: __("This Fiscal Year"), from: parse(fy.from), to: parse(fy.to) },
				pfy && { label: __("Last Fiscal Year"), from: parse(pfy.from), to: parse(pfy.to) },
				fy && { label: __("Fiscal Year to Date"), from: parse(fy.from), to: t },
				{ label: __("Last 30 Days"), from: add_days(t, -29), to: t },
				{ label: __("Last 90 Days"), from: add_days(t, -89), to: t },
			].filter(Boolean);
		}

		fy_quarters() {
			const fy = (this.fiscal_years || [])[0];
			if (!fy) return [];
			const start = parse(fy.from);
			return [0, 1, 2, 3].map((q) => {
				const from = new Date(start.getFullYear(), start.getMonth() + q * 3, 1);
				const to = new Date(start.getFullYear(), start.getMonth() + q * 3 + 3, 0);
				return { label: `Q${q + 1} · ${MONTHS[from.getMonth()]}–${MONTHS[to.getMonth()]} ${to.getFullYear()}`, from, to };
			});
		}

		all_presets() {
			return this.range_presets().concat(this.fy_quarters());
		}

		render_presets() {
			const item = (p) => {
				const active = ymd(p.from) === this.state.from && ymd(p.to) === this.state.to;
				return `<button class="rtt-preset ${active ? "active" : ""}" data-from="${ymd(p.from)}" data-to="${ymd(p.to)}">
					<span>${esc(p.label)}</span><span class="rtt-muted">${short(p.from)} – ${short(p.to)}</span></button>`;
			};
			const quarters = this.fy_quarters();
			const fy = (this.fiscal_years || [])[0];
			this.$root.find(".rtt-preset-pop").html(
				this.range_presets().map(item).join("") +
					(quarters.length ? `<div class="rtt-pop-title">${__("Quarters of {0}", [esc(fy.name)])}</div>${quarters.map(item).join("")}` : "")
			);
		}

		open_calendar() {
			const $pop = this.$root.find(".rtt-cal-pop");
			if (!$pop.hasClass("hidden")) return;
			this.close_pops();
			const from = parse(this.state.from);
			this.cal = { view: month_start(from), start: from, end: parse(this.state.to), picking: false, hover: null };
			$pop.removeClass("hidden");
			this.render_calendar();
		}

		render_calendar() {
			const c = this.cal;
			if (!c) return;
			const left = c.view;
			const right = new Date(left.getFullYear(), left.getMonth() + 1, 1);
			this.$root.find(".rtt-cal-pop").html(`<div class="rtt-cal">${this.month_html(left, 0)}${this.month_html(right, 1)}</div>`);
			this.paint_range();
		}

		month_html(m, side) {
			const y = m.getFullYear();
			const mo = m.getMonth();
			const first = new Date(y, mo, 1);
			const grid_start = add_days(first, -first.getDay());
			const now = today();
			const years = [];
			for (let yy = now.getFullYear() - 19; yy <= now.getFullYear() + 1; yy++) years.push(yy);
			if (!years.includes(y)) years.push(y);
			years.sort((a, b) => a - b);
			let cells = "";
			for (let i = 0; i < 42; i++) {
				const d = add_days(grid_start, i);
				const cls = ["rtt-d", d.getMonth() !== mo ? "other" : "", ymd(d) === ymd(now) ? "today" : "", i % 7 === 0 ? "rs" : "", i % 7 === 6 ? "re" : ""].filter(Boolean).join(" ");
				cells += `<button type="button" class="${cls}" data-d="${ymd(d)}"><span>${d.getDate()}</span></button>`;
			}
			const nav = (dir) =>
				`<button type="button" class="rtt-cal-nav" data-nav="${dir}" aria-label="${dir < 0 ? __("Previous month") : __("Next month")}">${dir < 0 ? ICON.left : ICON.right}</button>`;
			return `<div class="rtt-cal-month">
				<div class="rtt-cal-head">
					${side === 0 ? nav(-1) : `<span class="rtt-cal-navgap"></span>`}
					<span class="rtt-cal-sels">
						<span class="rtt-cal-selwrap"><select class="rtt-cal-sel" data-side="${side}" data-part="m" aria-label="${__("Month")}">${MONTHS.map(
				(n, i) => `<option value="${i}" ${i === mo ? "selected" : ""}>${__(n)}</option>`
			).join("")}</select>${ICON.down}</span>
						<span class="rtt-cal-selwrap"><select class="rtt-cal-sel" data-side="${side}" data-part="y" aria-label="${__("Year")}">${years
				.map((yy) => `<option value="${yy}" ${yy === y ? "selected" : ""}>${yy}</option>`)
				.join("")}</select>${ICON.down}</span>
					</span>
					${side === 1 ? nav(1) : `<span class="rtt-cal-navgap"></span>`}
				</div>
				<div class="rtt-cal-grid">${WEEKDAYS.map((w) => `<div class="rtt-cal-wd">${__(w)}</div>`).join("")}${cells}</div>
			</div>`;
		}

		paint_range() {
			const c = this.cal;
			if (!c) return;
			let a = c.start ? ymd(c.start) : null;
			let b = c.picking ? (c.hover ? ymd(c.hover) : a) : c.end ? ymd(c.end) : null;
			if (a && b && b < a) [a, b] = [b, a];
			this.$root.find(".rtt-cal-pop .rtt-d").each((_, el) => {
				const d = el.getAttribute("data-d");
				const inr = a && b && d >= a && d <= b;
				el.classList.toggle("in", !!inr);
				el.classList.toggle("start", d === a);
				el.classList.toggle("end", d === b);
			});
		}

		pick_day(key) {
			const c = this.cal;
			if (!c) return;
			const d = parse(key);
			if (!c.picking) {
				c.start = d;
				c.end = null;
				c.hover = d;
				c.picking = true;
				this.paint_range();
				this.$root.find(".rtt-dr-input").val(`${user_date(key)} - …`);
				return;
			}
			let [a, b] = [c.start, d];
			if (ymd(b) < ymd(a)) [a, b] = [b, a];
			this.apply_range(a, b);
		}

		apply_range(from, to) {
			this.state.from = ymd(from);
			this.state.to = ymd(to);
			this.close_pops();
			this.$root.find(".rtt-dr-input").blur();
			this.update_range_label();
			this.reload();
		}

		apply_typed_range(text) {
			const q = String(text || "").trim();
			const parts = q.split(/\s+(?:-|–|to)\s+/i);
			if (parts.length === 2) {
				const a = this.user_to_ymd(parts[0]);
				const b = this.user_to_ymd(parts[1]);
				if (a && b) return this.apply_range(parse(a <= b ? a : b), parse(a <= b ? b : a));
			}
			const p = this.parse_range(q.toLowerCase());
			if (p) return this.apply_range(p.from, p.to);
			frappe.show_alert({ message: __("Could not read that date range. Pick the dates in the calendar instead."), indicator: "orange" });
			this.update_range_label();
		}

		user_to_ymd(s) {
			const v = frappe.datetime.user_to_str(String(s).trim());
			return /^\d{4}-\d{2}-\d{2}$/.test(v || "") ? v : null;
		}

		parse_range(q) {
			if (!q) return null;
			const t = today();
			const months = MONTHS.map((m) => m.toLowerCase());
			let m = q.match(/^last\s+(\d+)\s*(day|week|month)s?$/);
			if (m) {
				const n = Number(m[1]);
				const from = m[2] === "day" ? add_days(t, -n + 1) : m[2] === "week" ? add_days(t, -n * 7 + 1) : new Date(t.getFullYear(), t.getMonth() - n, t.getDate() + 1);
				return { from, to: t };
			}
			m = q.match(/^q([1-4])$/);
			if (m) return this.fy_quarters()[Number(m[1]) - 1] || null;
			m = q.match(/^fy\s*(\d{4})/);
			if (m) {
				const fy = (this.fiscal_years || []).find((f) => f.name.startsWith(m[1]));
				return fy ? { from: parse(fy.from), to: parse(fy.to) } : { from: new Date(Number(m[1]), 3, 1), to: new Date(Number(m[1]) + 1, 2, 31) };
			}
			m = q.match(/^([a-z]{3})[a-z]*\s*(\d{4})?$/);
			if (m && months.includes(m[1])) {
				const d = new Date(m[2] ? Number(m[2]) : t.getFullYear(), months.indexOf(m[1]), 1);
				return { from: d, to: month_end(d) };
			}
			m = q.match(/^(\d{4})$/);
			if (m) return { from: new Date(Number(m[1]), 0, 1), to: new Date(Number(m[1]), 11, 31) };
			const preset = this.all_presets().find((p) => p.label.toLowerCase() === q);
			return preset || null;
		}

		// ------------------------------------------------------------ accounts + summary
		render_accounts() {
			const html = (this.accounts || [])
				.map((a) => {
					const bank = a.bank || a.account_name || a.name;
					return `
					<div class="rtt-acct ${a.name === this.state.account ? "active" : ""}" data-name="${esc(a.name)}" role="button" tabindex="0">
						<div class="rtt-acct-top">
							${bank_avatar(a)}
							<span class="rtt-acct-bank">${esc(bank)}</span>
							${a.open_count ? `<span class="rtt-pill rtt-pill-amber">${__("{0} open", [a.open_count])}</span>` : `<span class="rtt-pill rtt-pill-green">${__("All clear")}</span>`}
						</div>
						<div class="rtt-acct-name">${esc(a.name)}${a.account_type ? ` <span class="rtt-chip">${esc(a.account_type)}</span>` : ""}</div>
						<div class="rtt-acct-gl">${esc(a.account || "")}${a.mask ? ` · ••${esc(a.mask)}` : ""}</div>
					</div>`;
				})
				.join("");
			this.$root.find(".rtt-accounts").html(html || `<div class="rtt-muted">${__("No bank accounts for this company")}</div>`);
		}

		refresh_summary() {
			if (!this.state.account) return Promise.resolve();
			const acct = this.state.account;
			return call("get_account_summary", { bank_account: acct, from_date: this.state.from, to_date: this.state.to })
				.then((s) => {
					if (acct !== this.state.account) return;
					this.summary = s;
					const pct = s.total ? Math.round((s.reconciled / s.total) * 100) : 0;
					const diff = s.difference;
					const diff_html =
						diff == null
							? `<span class="rtt-muted">—</span>`
							: Math.abs(diff) < 0.005
							? `<span class="rtt-green">${ICON.ok} ${__("Matched")}</span>`
							: `<span class="rtt-red">${this.money(diff)}</span>`;
					const bank_html =
						s.closing_statement == null
							? `<a class="rtt-set" data-act="set-statement">${__("Set")}</a>`
							: `<a class="rtt-set" data-act="set-statement" title="${__("Change")}">${this.money(s.closing_statement)}</a>${
									s.statement_source === "derived" ? `<span class="rtt-muted" title="${esc(__("Worked out from the last imported statement balance and the lines imported after it"))}"> *</span>` : ""
							  }`;
					const a = this.account;
					// v16 Banking: the balances sit in a column beside the account cards and the tabs
					this.$root.find(".rtt-summary").html(`
						<div class="rtt-sum-title"><b title="${esc(a.name || "")}">${esc(a.account_name || a.name || "")}</b><span>${__("as on {0}", [user_date(this.state.to)])}</span></div>
						<div class="rtt-sum-row"><span>${__("Opening Balance")}</span><b>${this.money(s.opening_balance)}</b></div>
						<div class="rtt-sum-row"><span>${__("Closing (system)")}<i class="rtt-tip" title="${esc(__("Balance of {0} in your books on {1}", [s.gl_account, user_date(this.state.to)]))}">${ICON.info}</i></span><b>${this.money(s.closing_system)}</b></div>
						<div class="rtt-sum-row"><span>${__("Closing (statement)")}<a class="rtt-tip" data-act="set-statement" title="${esc(__("Enter the closing balance shown in the bank statement"))}">${ICON.edit}</a></span><b>${bank_html}</b></div>
						<div class="rtt-sum-row rtt-sum-diff"><span>${__("Difference")}</span><b>${diff_html}</b></div>
						<div class="rtt-sum-row"><span class="rtt-sum-rec">${__("Reconciled")}<span class="rtt-progress" title="${pct}%"><span style="width:${pct}%"></span></span></span><b>${s.reconciled} / ${s.total}</b></div>`);
				})
				.catch(noop);
		}

		set_statement_balance() {
			const d = new frappe.ui.Dialog({
				title: __("Closing balance as per bank statement"),
				fields: [
					{ fieldname: "date", fieldtype: "Date", label: __("As on"), default: this.state.to, reqd: 1 },
					{
						fieldname: "balance",
						fieldtype: "Currency",
						label: __("Closing balance shown in the bank statement"),
						default: this.summary && this.summary.closing_statement,
						description: __("Importing a statement that has a Balance column fills this in automatically."),
					},
				],
				primary_action_label: __("Save"),
				primary_action: (v) => {
					call("set_statement_balance", { bank_account: this.state.account, date: v.date, balance: v.balance })
						.then(() => {
							d.hide();
							this.refresh_summary();
							if (this.state.tab === "statement") this.render_tab();
						})
						.catch(noop);
				},
			});
			d.$wrapper.addClass("rtt-dialog");
			d.show();
		}

		// ------------------------------------------------------------ tabs
		render_tab() {
			if (!this.state.account) return;
			const tab = this.state.tab;
			if (tab === "statement") return this.render_statement();
			if (tab === "transactions") return this.render_transactions();
			if (tab === "clearance") return this.render_clearance();
			if (tab === "incorrect") return this.render_incorrect();
			return this.render_match();
		}

		empty_html(title, text, extra = "") {
			return `<div class="rtt-empty"><div class="rtt-empty-title">${esc(title)}</div><div class="rtt-muted">${esc(text || "")}</div>${extra}</div>`;
		}

		// ============================================================ MATCH & RECONCILE
		render_match() {
			const subtabs = [
				["unreconciled", __("To reconcile")],
				["reconciled", __("Reconciled")],
				["all", __("All")],
			];
			this.$body.html(`
				<div class="rtt-match">
					<div class="rtt-left">
						<div class="rtt-subtabs">
							${subtabs
								.map(
									([k, l]) => `<button class="rtt-subtab ${this.state.status === k ? "active" : ""}" data-status="${k}">${l} <span class="rtt-count" data-count="${k}">${
										this.state.counts[k] || 0
									}</span></button>`
								)
								.join("")}
						</div>
						<div class="rtt-filters">
							<div class="rtt-search-wrap">${ICON.search}<input class="rtt-input rtt-search" placeholder="${__("Search narration, reference or party")}" value="${esc(this.state.search)}"><span class="rtt-results"><b class="rtt-res-n">${
								this.state.counts[this.state.status] || 0
							}</b> ${__("results")}</span></div>
							<input class="rtt-input rtt-amount" inputmode="decimal" placeholder="${__("Amount")}" value="${esc(this.state.amount)}">
							<label class="rtt-sel-wrap" title="${esc(__("Money in or out"))}">${ICON.inout}<select class="rtt-input rtt-direction">
								<option value="all">${__("In & Out")}</option>
								<option value="in" ${this.state.direction === "in" ? "selected" : ""}>${__("Money in")}</option>
								<option value="out" ${this.state.direction === "out" ? "selected" : ""}>${__("Money out")}</option>
							</select>${ICON.down}</label>
						</div>
						<div class="rtt-bulkbar hidden"></div>
						<div class="rtt-list"></div>
					</div>
					<div class="rtt-right">
						<div class="rtt-pane-title">${__("Match or Create")}</div>
						<div class="rtt-panel"></div>
					</div>
				</div>`);
			const $m = this.$body.find(".rtt-match");
			$m.find(".rtt-subtab").on("click", (e) => {
				this.state.status = $(e.currentTarget).data("status");
				$m.find(".rtt-subtab").removeClass("active");
				$(e.currentTarget).addClass("active");
				this.state.selected = null;
				this.load_txns();
			});
			// every line of the period is loaded; more come in as the list is scrolled to the end
			$m.find(".rtt-list").on("scroll", (e) => {
				const el = e.currentTarget;
				if (this.state.has_more && !this.loading_more && el.scrollTop + el.clientHeight >= el.scrollHeight - 200) this.load_txns(true);
			});
			$m.find(".rtt-search").on(
				"input",
				frappe.utils.debounce((e) => {
					this.state.search = e.target.value;
					this.load_txns();
				}, 300)
			);
			$m.find(".rtt-amount").on(
				"input",
				frappe.utils.debounce((e) => {
					this.state.amount = String(pnum(e.target.value) || "");
					this.load_txns();
				}, 400)
			);
			$m.find(".rtt-direction").on("change", (e) => {
				this.state.direction = e.target.value;
				this.load_txns();
			});
			$m.on("click", ".rtt-txn", (e) => {
				if ($(e.target).closest("button,a,input").length) return;
				this.select_txn($(e.currentTarget).attr("data-name"));
			});
			$m.on("click", "[data-act=accept-best]", (e) => this.accept_best($(e.currentTarget).closest(".rtt-txn").attr("data-name"), $(e.currentTarget)));
			$m.on("click", "[data-act=quick-create]", (e) => {
				const name = $(e.currentTarget).closest(".rtt-txn").attr("data-name");
				const kind = $(e.currentTarget).attr("data-kind");
				this.select_txn(name, { ptab: "create" });
				this.open_entry(kind);
			});
			$m.on("click", "[data-act=more]", () => this.load_txns(true));
			$m.on("click", "[data-act=import]", () => this.open_import());
			this.render_panel();
			this.load_txns();
		}

		load_txns(append = false) {
			const s = this.state;
			if (append && this.loading_more) return Promise.resolve();
			if (!append) s.start = 0;
			const $list = this.$body.find(".rtt-list");
			if (!append) $list.html(`<div class="rtt-skel"></div>`.repeat(6));
			// a later full reload makes an older one (and its appends) stale; an append keeps the token
			const token = append ? this.list_token : (this.list_token = (this.list_token || 0) + 1);
			this.loading_more = append;
			return call("get_transactions", {
				bank_account: s.account,
				from_date: s.from,
				to_date: s.to,
				status: s.status,
				direction: s.direction,
				search: s.search,
				amount: s.amount,
				start: s.start,
				// all lines of the selected period at once (the server allows up to 500 per call)
				page_length: 500,
			})
				.then((r) => {
					if (token !== this.list_token) return;
					s.txns = append ? s.txns.concat(r.transactions) : r.transactions;
					s.counts = r.counts;
					s.has_more = r.transactions.length === r.page_length;
					s.start = r.start + r.transactions.length;
					this.paint_counts();
					this.render_list();
					this.fetch_best(r.transactions.filter((t) => !t.is_reconciled).map((t) => t.name));
					if (append) return;
					// a line opened from the Transactions tab
					const want = this.pending_select;
					this.pending_select = null;
					if (want && s.txns.find((t) => t.name === want)) {
						s.selected = null;
						this.select_txn(want);
						return;
					}
					const still = s.selected && s.txns.find((t) => t.name === s.selected.name);
					if (!still) {
						s.selected = null;
						if (s.txns.length) this.select_txn(s.txns[0].name, { no_scroll: true });
						else this.render_panel();
					}
				})
				.catch(() => {
					if (!append) $list.html(this.empty_html(__("Could not load bank lines"), __("Please try again.")));
				})
				.finally(() => {
					if (token === this.list_token) this.loading_more = false;
				});
		}

		// counts on the To reconcile / Reconciled / All buttons, and "N results" for the list on screen
		paint_counts() {
			const c = this.state.counts || {};
			Object.entries(c).forEach(([k, v]) => this.$body.find(`[data-count=${k}]`).text(v));
			this.$body.find(".rtt-res-n").text(c[this.state.status] || 0);
		}

		fetch_best(names) {
			if (!names.length) return;
			const chunks = [];
			for (let i = 0; i < names.length; i += 20) chunks.push(names.slice(i, i + 20));
			const token = this.list_token;
			chunks.reduce(
				(p, chunk) =>
					p.then(() => {
						if (token !== this.list_token) return;
						return call("get_best_matches", { names: JSON.stringify(chunk), threshold: this.threshold })
							.then((best) => {
								if (token !== this.list_token) return;
								chunk.forEach((n) => {
									this.state.best[n] = best[n] || null;
									this.render_txn_match(n);
								});
								this.render_bulkbar();
							})
							.catch(noop);
					}),
				Promise.resolve()
			);
		}

		render_list() {
			const s = this.state;
			const $list = this.$body.find(".rtt-list");
			if (!s.txns.length) {
				$list.html(
					s.status === "unreconciled" && !s.search && !s.amount
						? this.empty_html(
								__("All caught up!"),
								__("Every bank line in this period is reconciled. Import the next bank statement to continue."),
								`<button class="btn btn-sm btn-default" data-act="import">${ICON.upload} ${__("Import Statement")}</button>`
						  )
						: this.empty_html(__("No bank lines"), __("Nothing matches these filters in the selected period."))
				);
				this.render_bulkbar();
				return;
			}
			$list.html(
				s.txns.map((t) => this.txn_html(t)).join("") +
					(s.has_more ? `<button class="btn btn-default btn-sm rtt-more" data-act="more">${__("Load more")}</button>` : "")
			);
			this.highlight();
			this.render_bulkbar();
		}

		txn_html(t) {
			const is_in = t.direction === "Receive";
			const partial = !t.is_reconciled && flt(t.unallocated_amount) < flt(t.amount) - 0.005;
			const ref = t.reference_number || t.transaction_id || "";
			// v16 Banking card: date, Ref and the in/out arrow on top; narration and amount below
			return `
			<div class="rtt-txn ${is_in ? "is-in" : "is-out"} ${t.is_reconciled ? "is-done" : ""}" data-name="${esc(t.name)}">
				<div class="rtt-txn-row">
					<span class="rtt-date">${user_date(t.date)}</span>
					${ref ? `<span class="rtt-ref" title="${esc(ref)}">${__("Ref")}: ${esc(ref)}</span>` : ""}
					${t.party ? `<span class="rtt-chip">${esc(t.party)}</span>` : ""}
					<span class="rtt-grow"></span>
					<span class="rtt-dir ${is_in ? "in" : "out"}" title="${is_in ? __("Money in") : __("Money out")}">${is_in ? ICON.din2 : ICON.dout}</span>
				</div>
				<div class="rtt-txn-row rtt-txn-main">
					<div class="rtt-txn-desc" title="${esc(t.description)}">${esc(t.description || __("No narration"))}</div>
					<span class="rtt-amt ${is_in ? "in" : "out"}">${this.money(t.amount)}</span>
				</div>
				${partial ? `<div class="rtt-left-amt">${__("{0} still to match", [this.money(t.unallocated_amount)])}</div>` : ""}
				<div class="rtt-txn-match" data-match="${esc(t.name)}">${this.txn_match_html(t)}</div>
			</div>`;
		}

		vouchers_html(vouchers) {
			return (vouchers || [])
				.map((v) => {
					const refs = (v.refs || []).filter((r) => r.name);
					return `${link(v.doctype, v.name)}${refs.length ? ` <span class="rtt-muted">${__("for")}</span> ${refs.map((r) => link(r.doctype, r.name)).join(", ")}` : ""}`;
				})
				.join(", ");
		}

		txn_match_html(t) {
			if (t.is_reconciled) {
				return `<div class="rtt-m done">${ICON.ok}<span class="rtt-ellipsis">${this.vouchers_html(t.vouchers) || __("Reconciled")}</span></div>`;
			}
			const b = this.state.best[t.name];
			if (b === undefined) return `<div class="rtt-m wait">${__("Looking for a match…")}</div>`;
			if (b && (b.confident || cint(b.score) >= POSSIBLE)) {
				const what = b.is_invoice ? __(b.doctype) : doc_label(b.doctype);
				return `<div class="rtt-m ${b.confident ? "good" : "maybe"}">
					${b.confident ? ICON.ok : ICON.dot}
					<span class="rtt-ellipsis">${b.confident ? "" : `${__("Possible")}: `}${what} <b>${esc(b.name)}</b>${b.party_name ? ` · ${esc(b.party_name)}` : ""}${
					b.amount_difference ? ` · <span class="rtt-red">${__("differs by {0}", [this.money(Math.abs(b.amount_difference))])}</span>` : ""
				}</span>
					<button class="btn btn-xs ${b.confident ? "btn-primary" : "btn-default"}" data-act="accept-best">${b.is_invoice ? __("Pay & Reconcile") : __("Accept")}</button>
				</div>`;
			}
			const s = this.suggest_for(t);
			return `<div class="rtt-m none"><span class="rtt-ellipsis">${__("No matching entry in books")} · ${esc(s.hint)}</span>
				<button class="btn btn-xs btn-default" data-act="quick-create" data-kind="${s.kind}">${kind_title(s.kind)}</button></div>`;
		}

		render_txn_match(name) {
			const t = this.state.txns.find((x) => x.name === name);
			if (!t) return;
			this.$body.find(`[data-match="${CSS.escape(name)}"]`).html(this.txn_match_html(t));
		}

		highlight() {
			const sel = this.state.selected && this.state.selected.name;
			this.$body.find(".rtt-txn").each((_, el) => $(el).toggleClass("active", $(el).attr("data-name") === sel));
		}

		render_bulkbar() {
			const $bar = this.$body.find(".rtt-bulkbar");
			if (!$bar.length) return;
			const sure =
				this.state.status === "reconciled"
					? []
					: this.state.txns.filter((t) => {
							const b = this.state.best[t.name];
							return !t.is_reconciled && b && b.confident && (!b.is_invoice || this.settings.invoice_payments);
					  });
			if (!sure.length) {
				$bar.addClass("hidden").empty();
				return;
			}
			$bar.removeClass("hidden").html(`
				<span>${ICON.bolt} ${__("{0} bank lines have a sure match", [sure.length])}</span>
				<button class="btn btn-xs btn-primary" data-act="accept-all-sure">${__("Reconcile all {0}", [sure.length])}</button>`);
			$bar.find("[data-act=accept-all-sure]").on("click", () => this.auto_reconcile(sure.map((t) => t.name)));
		}

		// what to create for a line with no match: remembered choice, loan template, narration hints
		suggest_for(t) {
			const rule = this.rule_for(t);
			if (rule && KINDS.includes(rule.kind)) return { kind: rule.kind, hint: __("Last time: {0}", [rule.label || kind_label(rule.kind)]) };
			if (rule && rule.account) return { kind: "journal", hint: __("Last time: {0}", [rule.account]) };
			if (t.direction === "Pay") {
				const tpl = this.template_for(t);
				if (tpl) return { kind: "loan", hint: __("Loan EMI · {0}", [tpl]) };
			}
			const action = t.detected && t.detected.action;
			if (action === "Internal Transfer") return { kind: "transfer", hint: __("Looks like a transfer between own accounts") };
			if (action === "Contra Entry") return { kind: "journal", hint: __("Looks like a cash deposit or withdrawal") };
			if (BANK_CHARGE_HINT.test(String(t.description || "").toUpperCase()))
				return { kind: "journal", hint: t.direction === "Receive" ? __("Interest or refund from the bank?") : __("Bank charges, interest or tax?") };
			return { kind: "payment", hint: t.direction === "Receive" ? __("Customer receipt?") : __("Supplier payment?") };
		}

		// a loan EMI entry is built from a Journal Entry Template that holds this bank's GL account
		loan_templates() {
			const gl = this.account.account;
			return (this.templates || []).filter((tp) => (tp.accounts || []).includes(gl) && tp.accounts.some((a) => a && a !== gl));
		}

		template_for(t) {
			const tokens = words(t.description).filter((w) => !IFSC.test(w) && !UPI_HANDLE.test(w));
			const templates = this.loan_templates();
			if (!tokens.length || !templates.length) return null;
			const text = tokens.join(" ");
			const squashed = tokens.join(""); // banks often run the lender's name together: ACHDR/HeroFincorpLimited/...
			const loanish = LOAN_HINT.test(text);
			let best = null;
			let best_score = 0;
			for (const tpl of templates) {
				const all = words(tpl.name);
				const whole = all.join("");
				if (whole.length >= 6 && squashed.includes(whole) && (loanish || whole.length >= 10)) {
					if (best_score < 2) {
						best = tpl.name;
						best_score = 2;
					}
					continue;
				}
				const key = all.filter((w) => w.length >= 3 && !TEMPLATE_NOISE.has(w));
				if (!key.length) continue;
				const hits = key.filter(
					(w) =>
						(w.length >= 4 && squashed.includes(w)) ||
						tokens.some((tok) => tok === w || (w.length >= 4 && tok.length >= 4 && w.startsWith(tok)))
				).length;
				if (!hits) continue;
				const score = hits / key.length;
				const sure = hits === key.length && (key.length >= 2 || loanish);
				if ((sure || (score >= 0.5 && loanish)) && score > best_score) {
					best = tpl.name;
					best_score = score;
				}
			}
			return best;
		}

		// ---------------------------------------------------------- right panel
		select_txn(name, opts = {}) {
			const t = this.state.txns.find((x) => x.name === name);
			if (!t) return Promise.resolve();
			const same = this.state.selected && this.state.selected.name === name;
			if (same && !opts.ptab && !opts.kind && !opts.force) return Promise.resolve();
			this.state.selected = t;
			if (!same || opts.force) {
				this.state.cand_checked.clear();
				this.state.candidates = [];
				this.cand_meta = null;
			}
			if (!same) {
				this.state.cand_filter = "all";
				this.state.kind = null;
				this.state.ptab = "match";
				this.state.ptab_auto = true;
			}
			if (opts.ptab) {
				this.state.ptab = opts.ptab;
				this.state.ptab_auto = false;
			}
			if (opts.kind) this.state.kind = opts.kind;
			this.highlight();
			const el = this.$body.find(`.rtt-txn[data-name="${CSS.escape(name)}"]`)[0];
			if (el && el.scrollIntoView && !opts.no_scroll) el.scrollIntoView({ block: "nearest" });
			this.render_panel();
			if (t.is_reconciled || this.cand_meta) return Promise.resolve();
			return this.load_candidates();
		}

		render_panel() {
			const $p = this.$body.find(".rtt-panel");
			const t = this.state.selected;
			if (!t) {
				$p.html(`<div class="rtt-pick">${ICON.receipt}<div>${__("Select a transaction to match and reconcile with vouchers")}</div></div>`);
				return;
			}
			const is_in = t.direction === "Receive";
			const partial = !t.is_reconciled && flt(t.unallocated_amount) < flt(t.amount) - 0.005;
			$p.html(`
				<div class="rtt-ctx">
					<div class="rtt-ctx-row">
						<div>
							<div class="rtt-kicker ${is_in ? "in" : "out"}">${is_in ? __("Money in") : __("Money out")} · ${user_date(t.date)}</div>
							<div class="rtt-ctx-amt">${this.money(t.amount)}</div>
						</div>
						<div class="rtt-ctx-meta">
							${t.reference_number ? `<div><span>${__("Ref")}</span> ${esc(t.reference_number)}</div>` : ""}
							<div><span>${__("Bank line")}</span> ${link("Bank Transaction", t.name)}</div>
						</div>
					</div>
					<div class="rtt-ctx-desc">${esc(t.description || "")}</div>
					${partial ? `<div class="rtt-left-amt">${__("{0} already matched · {1} still to match", [this.money(flt(t.amount) - flt(t.unallocated_amount)), this.money(t.unallocated_amount)])}</div>` : ""}
				</div>
				${
					t.is_reconciled
						? `<div class="rtt-linked">
							<div class="rtt-section-title">${ICON.ok} ${__("Reconciled with")}</div>
							${(t.vouchers || [])
								.map(
									(v) => `<div class="rtt-linked-row"><span class="rtt-doc">${esc(doc_label(v.doctype))}</span> ${link(v.doctype, v.name)}
									${(v.refs || []).length ? `<span class="rtt-muted">${__("for")}</span> ${v.refs.map((r) => link(r.doctype, r.name)).join(", ")}` : ""}
									<span class="rtt-grow"></span><b>${this.money(v.allocated_amount)}</b></div>`
								)
								.join("")}
							<button class="btn btn-default btn-sm" data-act="undo">${__("Undo reconciliation")}</button>
						</div>`
						: `<div class="rtt-ptabs">
							<button class="rtt-ptab" data-ptab="match">${__("Match existing entry")} <span class="rtt-count rtt-cand-count hidden"></span></button>
							<button class="rtt-ptab" data-ptab="create">${__("Create new entry")}</button>
						</div>
						<div class="rtt-pbody"></div>`
				}`);
			$p.find("[data-act=undo]").on("click", (e) => busy($(e.currentTarget), this.undo(t.name)).catch(noop));
			$p.find(".rtt-ptab").on("click", (e) => this.set_ptab($(e.currentTarget).data("ptab"), true));
			if (!t.is_reconciled) this.set_ptab(this.state.ptab || "match", false);
		}

		set_ptab(ptab, user) {
			this.state.ptab = ptab;
			if (user) this.state.ptab_auto = false;
			const $p = this.$body.find(".rtt-panel");
			$p.find(".rtt-ptab").removeClass("active").filter(`[data-ptab=${ptab}]`).addClass("active");
			if (this.cand_meta && this.state.selected && this.cand_meta.name === this.state.selected.name) {
				$p.find(".rtt-cand-count").text(this.state.candidates.length).removeClass("hidden");
			}
			if (ptab === "match") this.render_match_body();
			else this.render_create_body();
		}

		load_candidates(search = "") {
			const t = this.state.selected;
			if (!t || t.is_reconciled) return Promise.resolve();
			this.$body.find(".rtt-cands").html(`<div class="rtt-skel rtt-skel-tall"></div>`.repeat(2));
			const p = call("get_match_candidates", { bank_transaction: t.name, search }).then((r) => {
				if (!this.state.selected || this.state.selected.name !== t.name) return;
				this.state.candidates = r.candidates || [];
				this.cand_meta = { name: t.name, transfer_pair: r.transfer_pair || null };
				this.$body.find(".rtt-cand-count").text(this.state.candidates.length).removeClass("hidden");
				if (this.tr && this.tr.txn === t.name) this.tr.on_pair();
				if (!search && this.state.ptab_auto) {
					const useful = this.state.candidates.some((c) => cint(c.score) >= POSSIBLE);
					if (!useful && this.state.ptab !== "create") return this.set_ptab("create", false);
				}
				if (this.state.ptab === "match") this.render_candidates();
			});
			return p.catch(noop);
		}

		render_match_body() {
			const $pb = this.$body.find(".rtt-pbody");
			const chips = [
				["all", __("All")],
				["Payment Entry", __("Payments")],
				["Journal Entry", __("Journals")],
				["invoice", __("Invoices")],
			];
			$pb.html(`
				<div class="rtt-cand-tools">
					<div class="rtt-search-wrap">${ICON.search}<input class="rtt-input rtt-cand-search" placeholder="${__("Search entries by number, party, reference or amount")}"></div>
					<div class="rtt-chips">${chips
						.map(([k, l]) => `<button class="rtt-fchip ${this.state.cand_filter === k ? "active" : ""}" data-f="${esc(k)}">${l}</button>`)
						.join("")}</div>
				</div>
				<div class="rtt-cands"></div>
				<div class="rtt-cand-foot hidden"></div>`);
			$pb.find(".rtt-cand-search").on(
				"input",
				frappe.utils.debounce((e) => this.load_candidates(e.target.value.trim()), 300)
			);
			$pb.find(".rtt-fchip").on("click", (e) => {
				this.state.cand_filter = $(e.currentTarget).attr("data-f");
				$pb.find(".rtt-fchip").removeClass("active");
				$(e.currentTarget).addClass("active");
				this.render_candidates();
			});
			if (this.cand_meta && this.state.selected && this.cand_meta.name === this.state.selected.name) this.render_candidates();
			else $pb.find(".rtt-cands").html(`<div class="rtt-skel rtt-skel-tall"></div>`.repeat(2));
		}

		cand_tag(c, is_top) {
			if (is_top && c.amount_match && cint(c.score) >= this.threshold) return { cls: "good", text: __("Best match") };
			if (cint(c.score) >= POSSIBLE) return { cls: "maybe", text: __("Possible match") };
			return { cls: "", text: "" };
		}

		render_candidates() {
			const $c = this.$body.find(".rtt-cands");
			if (!$c.length) return;
			const f = this.state.cand_filter;
			const all = this.state.candidates;
			const top_key = all.length ? `${all[0].doctype}|${all[0].name}` : null;
			const rows = all.filter((c) => f === "all" || (f === "invoice" ? c.is_invoice : c.doctype === f));
			if (!rows.length) {
				$c.html(
					this.empty_html(
						all.length ? __("Nothing of this type") : __("No matching entry in your books"),
						__("Create the entry in one step. It is submitted and reconciled automatically."),
						`<button class="btn btn-sm btn-primary" data-act="go-create">${__("Create new entry")}</button>`
					)
				);
				$c.find("[data-act=go-create]").on("click", () => this.set_ptab("create", true));
				this.render_cand_foot();
				return;
			}
			const flag = (ok) => (ok ? ICON.ok : ICON.no);
			$c.html(
				rows
					.map((c) => {
						const key = `${c.doctype}|${c.name}`;
						const tag = this.cand_tag(c, key === top_key);
						const facts = c.is_invoice
							? `<div><label>${__("Outstanding")}</label><b>${this.money(c.amount)} ${flag(c.amount_match)}</b></div>
								<div><label>${__("Invoice date")}</label><b>${user_date(c.posting_date) || "—"}</b></div>
								<div><label>${__("Due date")}</label><b>${user_date(c.due_date) || "—"}</b></div>`
							: `<div><label>${__("Amount")}</label><b>${this.money(c.amount)} ${flag(c.amount_match)}</b></div>
								<div><label>${__("Date")}</label><b>${user_date(c.posting_date) || "—"} ${flag(c.date_match)}</b></div>
								<div><label>${__("Reference")}</label><b class="rtt-ellipsis" title="${esc(c.reference || "")}">${c.reference ? `${esc(c.reference)} ${flag(c.reference_match)}` : "—"}</b></div>`;
						return `
						<div class="rtt-cand ${tag.cls === "good" ? "is-best" : ""}" data-key="${esc(key)}">
							<div class="rtt-cand-top">
								<input type="checkbox" class="rtt-cand-check" ${this.state.cand_checked.has(key) ? "checked" : ""} title="${__("Tick several entries to reconcile them together")}">
								<span class="rtt-doc">${esc(c.is_invoice ? __(c.doctype) : doc_label(c.doctype))}</span>
								${link(c.doctype, c.name)}
								${c.bill_no ? `<span class="rtt-muted">${esc(c.bill_no)}</span>` : ""}
								<span class="rtt-grow"></span>
								${tag.text ? `<span class="rtt-tag ${tag.cls}" title="${esc(c.comment || "")}">${tag.text}</span>` : ""}
							</div>
							${c.party_name ? `<div class="rtt-cand-party">${ICON.user} ${esc(c.party_name)}${c.party_type ? ` <span class="rtt-muted">· ${esc(__(c.party_type))}</span>` : ""}</div>` : ""}
							<div class="rtt-cand-facts">
								${facts}
								<div class="rtt-cand-act"><button class="btn btn-sm ${tag.cls === "good" ? "btn-primary" : "btn-default"}" data-act="reconcile-one">${
							c.is_invoice ? __("Pay & Reconcile") : __("Reconcile")
						}</button></div>
							</div>
							${c.is_invoice ? `<div class="rtt-cand-note">${__("Creates a Payment Entry for this invoice, submits it and links it to this bank line.")}</div>` : ""}
						</div>`;
					})
					.join("")
			);
			$c.find("[data-act=reconcile-one]").on("click", (e) => {
				const [doctype, ...rest] = $(e.currentTarget).closest(".rtt-cand").attr("data-key").split("|");
				busy($(e.currentTarget), this.do_reconcile(this.state.selected.name, [{ doctype, name: rest.join("|") }])).catch(noop);
			});
			$c.find(".rtt-cand-check").on("change", (e) => {
				const key = $(e.target).closest(".rtt-cand").attr("data-key");
				if (e.target.checked) this.state.cand_checked.add(key);
				else this.state.cand_checked.delete(key);
				this.render_cand_foot();
			});
			this.render_cand_foot();
		}

		render_cand_foot() {
			const $f = this.$body.find(".rtt-cand-foot");
			const keys = Array.from(this.state.cand_checked);
			if (!keys.length) return $f.addClass("hidden").empty();
			const total = keys.reduce((s, k) => {
				const c = this.state.candidates.find((x) => `${x.doctype}|${x.name}` === k);
				return s + (c ? Math.abs(flt(c.amount)) : 0);
			}, 0);
			const remaining = flt(this.state.selected.unallocated_amount) - total;
			$f.removeClass("hidden").html(`
				<span>${__("{0} selected", [keys.length])} · <b>${this.money(total)}</b></span>
				<span>${__("Left on bank line")}: <b class="${Math.abs(remaining) < 0.005 ? "rtt-green" : "rtt-red"}">${this.money(remaining)}</b></span>
				<span class="rtt-grow"></span>
				<button class="btn btn-sm btn-primary">${__("Reconcile selected")}</button>`);
			$f.find("button").on("click", (e) =>
				busy(
					$(e.currentTarget),
					this.do_reconcile(
						this.state.selected.name,
						keys.map((k) => {
							const [doctype, ...rest] = k.split("|");
							return { doctype, name: rest.join("|") };
						})
					)
				).catch(noop)
			);
		}

		// ---------------------------------------------------------- create new entry (dialogs laid out like ERPNext v16)
		render_create_body() {
			const t = this.state.selected;
			if (!t) return;
			const sug = this.suggest_for(t);
			const $pb = this.$body.find(".rtt-pbody");
			$pb.html(`
				<div class="rtt-actions">${KINDS.map(
					(k) => `
					<button type="button" class="rtt-action ${k === sug.kind ? "suggested" : ""}" data-kind="${k}" title="${__("Shortcut")}: Alt + ${KIND_KEY[k]}">
						<span class="rtt-action-ico">${KIND_ICON[k]}</span>
						<span class="rtt-action-text"><b>${kind_title(k)}</b><span>${kind_sub(k)}</span></span>
						${k === sug.kind ? `<span class="rtt-tag good">${__("Suggested")}</span>` : ""}
						<kbd class="rtt-key">Alt+${KIND_KEY[k]}</kbd>
					</button>`
				).join("")}</div>
				<div class="rtt-create-hint">${ICON.bolt}<span><b>${esc(sug.hint)}</b> ${__("The entry is submitted and reconciled in one step.")}</span></div>`);
			$pb.find(".rtt-action").on("click", (e) => this.open_entry($(e.currentTarget).attr("data-kind")));
		}

		open_entry(kind) {
			const t = this.state.selected;
			if (!t || t.is_reconciled || !KINDS.includes(kind)) return;
			if (this.dlg) this.dlg.hide();
			const meta = ENTRY_META()[kind];
			const d = new frappe.ui.Dialog({ title: meta.title, size: "extra-large" });
			d.$wrapper.addClass("rtt-dialog rtt-entry-dlg");
			d.$body.html(`
				<div class="rtt rtt-entry" data-kind="${kind}">
					<p class="rtt-entry-sub">${meta.sub}</p>
					<div class="rtt-entry-top">
						${this.txn_card(t)}
						<div class="rtt-entry-side"></div>
					</div>
					<div class="rtt-entry-main"></div>
					<div class="rtt-entry-foot">
						<div class="rtt-form-summary" data-f="summary"></div>
						<button type="button" class="btn btn-default btn-sm" data-act="cancel">${__("Cancel")}</button>
						<button type="button" class="btn btn-primary btn-sm" data-act="submit">${meta.submit}</button>
					</div>
				</div>`);
			const $f = d.$body.find(".rtt-entry");
			this.entry = { kind, t, d, $f, files: [] };
			this.dlg = d;
			d.onhide = () => {
				if (this.dlg !== d) return;
				this.dlg = this.entry = this.pay = this.je = this.tr = null;
			};
			$f.find("[data-act=cancel]").on("click", () => d.hide());
			$f.on("keydown", (e) => {
				if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
					e.preventDefault();
					$f.find("[data-act=submit]").not(".hidden").first().trigger("click");
				}
			});
			const focus = this[`form_${kind}`]($f, t);
			this.mount_common($f, t);
			d.show();
			this.focus_form($f, focus);
		}

		// the bank line, as on the left of the v16 dialogs
		txn_card(t) {
			const is_in = t.direction === "Receive";
			const a = this.account;
			const partial = flt(t.unallocated_amount) < flt(t.amount) - 0.005;
			return `
			<div class="rtt-tcard">
				<div class="rtt-tcard-row">
					<span class="rtt-tcard-bank">${ICON.bank}<span class="rtt-ellipsis">${esc(a.bank || a.account_name || a.name || "")}</span></span>
					<span class="rtt-tcard-dir ${is_in ? "in" : "out"}">${is_in ? ICON.din : ICON.dout} ${is_in ? __("Received") : __("Spent")}</span>
				</div>
				<div class="rtt-tcard-row">
					<span class="rtt-tcard-acct rtt-ellipsis">${esc(a.name || "")}</span>
					<b class="rtt-tcard-amt">${this.money(t.unallocated_amount)}</b>
				</div>
				<div class="rtt-tcard-date">${ICON.cal} ${long_date(t.date)}</div>
				<div class="rtt-tcard-desc">${esc(t.description || __("No narration"))}</div>
				${t.reference_number ? `<div class="rtt-tcard-ref">${__("Ref")}: ${esc(t.reference_number)}</div>` : ""}
				${partial ? `<div class="rtt-left-amt">${__("{0} of {1} still to match", [this.money(t.unallocated_amount), this.money(t.amount)])}</div>` : ""}
			</div>`;
		}

		dates_html() {
			return `<div class="rtt-grid g2">
				${field(req(__("Posting Date")), `<div class="rtt-linkhost rtt-datehost" data-f="posting_date"></div>`)}
				${field(req(__("Reference Date")), `<div class="rtt-linkhost rtt-datehost" data-f="reference_date"></div>`)}
			</div>`;
		}
		reference_html(t) {
			return field(req(__("Reference")), `<input class="rtt-input" data-f="reference" value="${esc(this.guess_reference(t))}" placeholder="${__("UTR / cheque / ref no.")}">`);
		}
		remarks_html(label, value, note) {
			return field(label, `<textarea class="rtt-input" rows="3" data-f="remarks">${esc(value || "")}</textarea>${note ? `<div class="rtt-fnote">${note}</div>` : ""}`);
		}
		attach_html() {
			return field(
				__("Attachments"),
				`<div class="rtt-attach" role="button" tabindex="0"><input type="file" multiple class="hidden">${__("Drop some files here, or click to select files")}</div><div class="rtt-attach-list"></div>`
			);
		}

		// posting date, reference date (follows the posting date until changed) and attachments
		mount_common($f, t) {
			const ent = this.entry;
			if ($f.find("[data-f=posting_date]").length) {
				ent.last_posting = t.date;
				ent.refdate = this.make_date($f.find("[data-f=reference_date]"), t.date);
				ent.posting = this.make_date($f.find("[data-f=posting_date]"), t.date, (v) => {
					if (this.entry !== ent || !v) return;
					const ref = ent.refdate.get_value();
					if (!ref || ref === ent.last_posting) ent.refdate.set_value(v);
					ent.last_posting = v;
				});
			}
			this.bind_attach($f);
		}

		make_date(host, value, onchange) {
			const $host = $(host).empty();
			const control = frappe.ui.form.make_control({
				parent: $host,
				df: { fieldtype: "Date", fieldname: `rtt_date_${++this.seq}`, onchange: () => onchange && onchange(control.get_value()) },
				render_input: true,
				only_input: true,
			});
			$host.append(`<span class="rtt-date-ico">${ICON.cal}</span>`);
			if (value) control.set_value(value);
			return control;
		}

		focus_form($f, sel) {
			setTimeout(() => {
				if (!$f.closest("body").length) return;
				let $el = sel ? $f.find(sel).filter(":visible").first() : $();
				if (!$el.length || ($el.is("input, select") && $el.val())) $el = $f.find("[data-act=submit]").not(".hidden");
				$el.trigger("focus");
			}, 400);
		}

		bind_attach($f) {
			const ent = this.entry;
			const $zone = $f.find(".rtt-attach");
			if (!$zone.length) return;
			const $input = $zone.find("input[type=file]");
			const draw = () =>
				$f.find(".rtt-attach-list").html(
					ent.files
						.map(
							(file, i) =>
								`<span class="rtt-file">${ICON.clip}<span class="rtt-ellipsis">${esc(file.name)}</span><button type="button" class="rtt-x" data-i="${i}" title="${__("Remove")}">${ICON.x}</button></span>`
						)
						.join("")
				);
			const add = (list) => {
				Array.from(list || []).forEach((file) => {
					if (!ent.files.some((f) => f.name === file.name && f.size === file.size)) ent.files.push(file);
				});
				draw();
			};
			$input.on("click", (e) => e.stopPropagation());
			$input.on("change", () => {
				add($input[0].files);
				$input.val("");
			});
			$zone.on("click", () => $input.trigger("click"));
			$zone.on("keydown", (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					$input.trigger("click");
				}
			});
			$zone.on("dragenter dragover", (e) => {
				e.preventDefault();
				$zone.addClass("over");
			});
			$zone.on("dragleave drop", (e) => {
				e.preventDefault();
				$zone.removeClass("over");
				if (e.type === "drop") add(((e.originalEvent || {}).dataTransfer || {}).files);
			});
			$f.on("click", ".rtt-file .rtt-x", (e) => {
				ent.files.splice(Number($(e.currentTarget).attr("data-i")), 1);
				draw();
			});
		}

		// files are attached to the voucher once it exists
		attach_files(files, doctype, name) {
			if (!files || !files.length || !name) return;
			const one = (file) => {
				const fd = new FormData();
				fd.append("file", file, file.name);
				fd.append("doctype", doctype);
				fd.append("docname", name);
				fd.append("is_private", 1);
				return fetch("/api/method/upload_file", {
					method: "POST",
					body: fd,
					credentials: "same-origin",
					headers: { Accept: "application/json", "X-Frappe-CSRF-Token": frappe.csrf_token },
				})
					.then((r) => {
						if (!r.ok) throw new Error(String(r.status));
						return null;
					})
					.catch(() => file.name);
			};
			Promise.all(files.map(one)).then((failed) => {
				failed = failed.filter(Boolean);
				if (failed.length) {
					frappe.msgprint({
						title: __("Attachments"),
						indicator: "orange",
						message: __("{0} was created, but these files could not be attached: {1}", [esc(name), failed.map(esc).join(", ")]),
					});
				} else {
					frappe.show_alert({ message: __("{0} attached to {1}", [files.length === 1 ? esc(files[0].name) : __("{0} files", [files.length]), esc(name)]), indicator: "green" });
				}
			});
		}

		// create on the server; on success close the dialog, move on, then attach the files
		submit_entry($btn, method, args, freeze, done, doctype) {
			const ent = this.entry;
			const files = ent ? ent.files.slice() : [];
			return busy($btn, call(method, args, { freeze })).then((r) => {
				if (ent && ent.d) ent.d.hide();
				done(r);
				this.attach_files(files, r.doctype || doctype, r.name);
			}, noop);
		}

		make_link(host, { doctype, value, filters, placeholder, onchange }) {
			const $host = $(host).empty();
			const control = frappe.ui.form.make_control({
				parent: $host,
				df: {
					fieldtype: "Link",
					fieldname: `rtt_link_${++this.seq}`,
					options: doctype,
					placeholder: placeholder || __("Search {0}", [__(doctype)]),
					get_query: filters ? () => ({ filters: typeof filters === "function" ? filters() : filters }) : undefined,
					onchange: () => onchange && onchange(control.get_value()),
				},
				render_input: true,
				only_input: true,
			});
			if (value) control.set_value(value);
			return control;
		}

		mode_select(t) {
			const guess = this.guess_mode(t) || this.modes[0] || "";
			return `<select class="rtt-input" data-f="mode"><option value=""></option>${this.modes
				.map((m) => `<option value="${esc(m)}" ${m === guess ? "selected" : ""}>${esc(m)}</option>`)
				.join("")}</select>`;
		}

		guess_mode(t) {
			const u = ` ${String(t.description || "").toUpperCase()} `;
			const checks = [
				["RTGS", /RTGS/],
				["NEFT", /NEFT/],
				["IMPS", /IMPS/],
				["UPI", /\bUPI/],
				["CHEQUE", /\bCHQ|CHEQUE|\bCLG\b|CLEARING/],
				["CASH", /\bCASH\b|\bATM\b/],
			];
			for (const [mode, re] of checks) {
				if (!re.test(u)) continue;
				const found = (this.modes || []).find((m) => m.toUpperCase() === mode);
				if (found) return found;
			}
			return "";
		}

		guess_reference(t) {
			const d = String(t.description || "").toUpperCase();
			const patterns = [
				/UTR\s*(?:NO\.?)?\s*[:.\-]?\s*([A-Z0-9]{10,22})/,
				/\b(?:NEFT|RTGS)\s*\*\s*[A-Z]{4}0[A-Z0-9]{6}\s*\*\s*([A-Z0-9]{8,22})/,
				/\b(?:IMPS|UPI|NEFT|RTGS)(?:[/\-:\s*]+(?:DR|CR|P2A|P2P|P2M|IN|OUT))?[/\-:\s*]+([A-Z0-9]*\d{9,}[A-Z0-9]*)/,
			];
			for (const re of patterns) {
				const m = d.match(re);
				if (m) return m[1].slice(0, 30);
			}
			return t.reference_number || t.transaction_id || "";
		}

		common_args($f, t) {
			const ent = this.entry || {};
			const posting = (ent.posting && ent.posting.get_value()) || t.date;
			const $amount = $f.find("[data-f=amount]");
			return {
				bank_transaction: t.name,
				posting_date: posting,
				reference_date: (ent.refdate && ent.refdate.get_value()) || posting,
				amount: $amount.length ? pnum($amount.val()) : flt(t.unallocated_amount),
				reference_no: String($f.find("[data-f=reference]").val() || "").trim(),
				remarks: $f.find("[data-f=remarks]").val() || "",
			};
		}
		flash($el, message) {
			frappe.show_alert({ message, indicator: "orange" });
			const $fld = $el.closest(".rtt-field, td");
			$fld.addClass("rtt-invalid");
			setTimeout(() => $fld.removeClass("rtt-invalid"), 2500);
			$fld.find("input, select, textarea").first().trigger("focus");
			return false;
		}
		check_amount($f) {
			const $a = $f.find("[data-f=amount]");
			if (pnum($a.val()) > 0) return true;
			return this.flash($a, __("Enter an amount greater than zero"));
		}

		// ----- Record Payment
		form_payment($f, t) {
			const is_in = t.direction === "Receive";
			const rule = this.rule_for(t);
			const pr = rule && rule.kind === "payment" ? rule : null;
			const st = (this.pay = {
				party_type: (pr && pr.party_type) || (is_in ? "Customer" : "Supplier"),
				party: "",
				invoices: [],
				manual: false,
				touched: false,
				inv_key: null,
				acct_key: null,
				acct_auto: null,
				ded: [],
			});
			$f.find(".rtt-entry-side").html(`
				<div class="rtt-entry-head">${is_in ? __("Received from") : __("Paid to")}</div>
				<div class="rtt-grid g-party">
					${field(
						req(__("Party Type")),
						`<select class="rtt-input" data-f="party_type">${["Customer", "Supplier", "Employee"]
							.map((o) => `<option value="${o}" ${o === st.party_type ? "selected" : ""}>${__(o)}</option>`)
							.join("")}</select>`
					)}
					${field(req(__("Party")), `<div class="rtt-linkhost" data-f="party"></div><div class="rtt-fhint" data-f="party_hint"></div>`)}
				</div>
				<div class="rtt-grid g2">
					${field(req(is_in ? __("Paid From (GL Account)") : __("Paid To (GL Account)")), `<div class="rtt-linkhost" data-f="party_account"></div>`)}
					${field(__("Mode of Payment"), this.mode_select(t))}
				</div>`);
			$f.find(".rtt-entry-main").html(`
				<div class="rtt-sec">
					<div class="rtt-sec-title">${__("Invoices")} <span class="rtt-sec-note" data-f="inv_note"></span></div>
					<div class="rtt-gwrap"><table class="rtt-gtable rtt-inv-table">
						<thead><tr>
							<th class="rtt-cb"><input type="checkbox" class="rtt-inv-all" title="${__("Tick all")}"></th>
							<th>${__("Reference Document")}</th><th>${__("Invoice No")}</th><th>${__("Due Date")}</th>
							<th class="r">${__("Grand Total")}</th><th class="r">${__("Outstanding")}</th><th class="r">${__("Allocated")}</th>
						</tr></thead>
						<tbody data-f="invoices"></tbody>
					</table></div>
					<div class="rtt-totals">
						<div><span>${__("Total Amount")}</span><input class="rtt-input rtt-sm rtt-num" inputmode="decimal" data-f="amount" value="${this.num(t.unallocated_amount)}" title="${__("Change it to record only part of the bank line")}"></div>
						<div><span>${__("Allocated")}</span><b data-f="allocated"></b></div>
						<div class="hidden" data-f="ded_row"><span>${__("Charges / Deductions")}</span><b data-f="ded_total"></b></div>
						<div class="hidden" data-f="adv_row"><span>${__("Unallocated (advance)")}</span><b data-f="unallocated"></b></div>
					</div>
				</div>
				<div class="rtt-sec">
					<div class="rtt-sec-title">${__("Other Charges / Deductions")} <span class="rtt-sec-note" data-f="ded_head"></span></div>
					<div class="rtt-gwrap"><table class="rtt-gtable rtt-ded-table">
						<colgroup><col style="width:40px"><col style="width:30%"><col style="width:22%"><col><col style="width:150px"><col style="width:40px"></colgroup>
						<thead><tr><th>#</th><th>${req(__("Account"))}</th><th>${req(__("Cost Center"))}</th><th>${__("Description")}</th><th class="r">${req(__("Amount"))}</th><th></th></tr></thead>
						<tbody></tbody>
					</table></div>
					<div class="rtt-fnote rtt-ded-note hidden">${__("A positive amount is debited to the account (bank charges, TDS the customer deducted). A negative amount is credited (TDS you deduct from a supplier).")}</div>
					<button type="button" class="btn btn-xs btn-default rtt-addrow" data-act="ded-add">${ICON.plus} ${__("Add Row")}</button>
				</div>
				<div class="rtt-entry-bottom">
					<div>${this.dates_html()}${this.reference_html(t)}${this.attach_html()}</div>
					<div>${this.remarks_html(__("Custom Remarks"), "", __("This will be auto-populated if not set."))}</div>
				</div>`);
			const mount = (value) => {
				st.ctrl = this.make_link($f.find("[data-f=party]"), {
					doctype: st.party_type,
					value,
					placeholder: __("Select {0}", [__(st.party_type)]),
					onchange: (v) => {
						st.party = v || "";
						this.load_invoices($f);
						this.load_party_account();
						this.pay_summary($f);
					},
				});
			};
			st.acctrl = this.make_link($f.find("[data-f=party_account]"), {
				doctype: "Account",
				filters: () => ({ company: this.state.company, is_group: 0, account_type: ["in", ["Receivable", "Payable"]] }),
				placeholder: __("Select Account"),
			});
			mount(pr && pr.party_type === st.party_type ? pr.party : "");
			$f.find("[data-f=party_type]").on("change", (e) => {
				st.party_type = e.target.value;
				st.party = "";
				st.touched = true;
				$f.find("[data-f=party_hint]").empty();
				mount("");
				this.load_invoices($f);
				this.load_party_account();
				this.pay_summary($f);
			});
			$f.find("[data-f=amount]").on("change", (e) => {
				e.target.value = this.num(pnum(e.target.value));
				if (!st.manual) this.auto_tick($f);
				this.pay_summary($f);
			});
			$f.on("change", ".rtt-inv-check", () => {
				st.manual = true;
				this.pay_summary($f);
			});
			$f.on("change", ".rtt-inv-all", (e) => {
				st.manual = true;
				$f.find(".rtt-inv-check").prop("checked", e.target.checked);
				this.pay_summary($f);
			});
			const ded_row = (e) => st.ded.find((r) => r.id === Number($(e.target).closest("tr").attr("data-id")));
			$f.on("click", "[data-act=ded-add]", () => {
				this.ded_sync();
				st.ded.push({ id: ++this.seq, account: "", cost_center: this.cost_center || "", description: "", amount: 0 });
				this.ded_render($f);
				$f.find(".rtt-ded-table tbody tr:last [data-c=account] input").trigger("focus");
			});
			$f.on("click", "[data-act=ded-del]", (e) => {
				const id = Number($(e.currentTarget).closest("tr").attr("data-id"));
				this.ded_sync();
				st.ded = st.ded.filter((r) => r.id !== id);
				this.ded_render($f);
			});
			$f.on("input", ".rtt-ded-table [data-c=amount]", (e) => {
				const row = ded_row(e);
				if (row) row.amount = pnum(e.target.value);
				if (!st.manual) this.auto_tick($f);
				this.pay_summary($f);
			});
			$f.on("change", ".rtt-ded-table [data-c=amount]", (e) => {
				const v = pnum(e.target.value);
				e.target.value = v ? this.num(v) : "";
			});
			$f.on("input", ".rtt-ded-table [data-c=description]", (e) => {
				const row = ded_row(e);
				if (row) row.description = e.target.value;
			});
			$f.find("[data-act=submit]").on("click", (e) => this.submit_payment($f, t, $(e.currentTarget)));
			if (!(pr && pr.party)) {
				this.party_guess(t).then((g) => {
					if (!g || this.pay !== st || st.party || st.touched) return;
					if (g.party_type !== st.party_type) {
						st.party_type = g.party_type;
						$f.find("[data-f=party_type]").val(g.party_type);
					}
					mount(g.party);
					$f.find("[data-f=party_hint]").html(
						`${ICON.ok} ${g.source === "bank" ? __("Taken from the bank line") : __("Found in the narration")}${
							g.party_name && g.party_name !== g.party ? ` · ${esc(g.party_name)}` : ""
						}`
					);
				});
			} else {
				$f.find("[data-f=party_hint]").html(`${ICON.ok} ${__("Same party as last time for this narration")}`);
			}
			this.load_invoices($f);
			this.ded_render($f);
			return "[data-f=party] input";
		}

		party_guess(t) {
			this.guess_cache = this.guess_cache || {};
			if (!this.guess_cache[t.name]) this.guess_cache[t.name] = call("detect_party", { bank_transaction: t.name }).catch(() => null);
			return this.guess_cache[t.name];
		}

		// Paid To / Paid From: the party's receivable or payable account, unless the user picked one
		load_party_account() {
			const st = this.pay;
			if (!st || !st.acctrl) return;
			const key = `${st.party_type}|${st.party}`;
			st.acct_key = key;
			const current = st.acctrl.get_value() || "";
			if (!st.party) {
				if (st.acct_auto && current === st.acct_auto) st.acctrl.set_value("");
				st.acct_auto = null;
				return;
			}
			call("get_party_account", { party_type: st.party_type, party: st.party, company: this.state.company })
				.then((acc) => {
					if (this.pay !== st || st.acct_key !== key || !acc) return;
					const now = st.acctrl.get_value() || "";
					if (now && now !== st.acct_auto) return;
					st.acct_auto = acc;
					st.acctrl.set_value(acc);
				})
				.catch(noop);
		}

		load_invoices($f) {
			const st = this.pay;
			if (!st) return;
			const $tb = $f.find("[data-f=invoices]");
			const msg = (text) => $tb.html(`<tr class="rtt-empty-row"><td colspan="7">${text}</td></tr>`);
			const key = `${st.party_type}|${st.party}`;
			if (st.inv_key === key) return;
			st.inv_key = key;
			st.invoices = [];
			st.manual = false;
			$f.find("[data-f=inv_note]").empty();
			if (!st.party) return msg(__("Choose the party to see its open invoices"));
			if (!["Customer", "Supplier"].includes(st.party_type)) return msg(__("Recorded against the employee (no invoices to settle)."));
			const doctype = st.party_type === "Customer" ? "Sales Invoice" : "Purchase Invoice";
			msg(__("Looking for open invoices of {0}…", [esc(st.party)]));
			call("get_open_invoices", { party_type: st.party_type, party: st.party, company: this.state.company })
				.then((rows) => {
					if (this.pay !== st || st.inv_key !== key) return;
					const due = (r) => String(r.due_date || r.posting_date || "");
					st.invoices = (rows || []).slice().sort((a, b) => due(a).localeCompare(due(b)) || String(a.posting_date).localeCompare(String(b.posting_date)));
					if (!st.invoices.length) {
						msg(__("{0} has no open invoices. The amount is kept as an advance.", [esc(st.party)]));
						this.pay_summary($f);
						return;
					}
					$tb.html(
						st.invoices
							.map(
								(r) => `<tr data-name="${esc(r.name)}"><td><input type="checkbox" class="rtt-inv-check"></td>
								<td>${link(doctype, r.name)}</td><td>${esc(r.bill_no || "—")}</td><td>${user_date(r.due_date)}</td>
								<td class="r">${this.money(r.grand_total)}</td><td class="r">${this.money(r.outstanding_amount)}</td><td class="r rtt-alloc"></td></tr>`
							)
							.join("")
					);
					$f.find("[data-f=inv_note]").text(__("ticked automatically, oldest due first"));
					this.auto_tick($f);
					this.pay_summary($f);
				})
				.catch(() => msg(__("Could not load the open invoices")));
		}

		// what the party settles: the bank amount plus (money in) or less (money out) the charges / deductions
		pay_amounts($f) {
			const is_in = !!(this.entry && this.entry.t.direction === "Receive");
			const amount = pnum($f.find("[data-f=amount]").val());
			const ded = this.ded_total();
			return { amount, ded, party: is_in ? amount + ded : amount - ded };
		}

		auto_tick($f) {
			const st = this.pay;
			if (!st || !st.invoices.length) return;
			const amount = this.pay_amounts($f).party;
			const exact = st.invoices.find((r) => Math.abs(flt(r.outstanding_amount) - amount) < 0.005);
			const pick = new Set();
			if (exact) pick.add(exact.name);
			else {
				let left = amount;
				st.invoices.forEach((r) => {
					if (left > 0.005) {
						pick.add(r.name);
						left -= flt(r.outstanding_amount);
					}
				});
			}
			$f.find(".rtt-inv-table tbody tr[data-name]").each((_, tr) => $(tr).find(".rtt-inv-check").prop("checked", pick.has($(tr).attr("data-name"))));
		}

		pay_summary($f) {
			const st = this.pay;
			if (!st) return;
			const { ded, party: party_amt } = this.pay_amounts($f);
			let left = party_amt;
			let due_after = 0;
			let allocated = 0;
			const paid = [];
			const $rows = $f.find(".rtt-inv-table tbody tr[data-name]");
			$rows.each((_, tr) => {
				const $tr = $(tr);
				const inv = st.invoices.find((r) => r.name === $tr.attr("data-name"));
				const on = $tr.find(".rtt-inv-check").is(":checked");
				let alloc = 0;
				if (on && inv) {
					alloc = Math.min(flt(inv.outstanding_amount), Math.max(left, 0));
					left -= alloc;
					allocated += alloc;
					due_after += flt(inv.outstanding_amount) - alloc;
					if (alloc > 0.005) paid.push(inv.name);
				}
				$tr.toggleClass("on", on).find(".rtt-alloc").text(on && alloc > 0.005 ? this.money(alloc) : "");
			});
			$f.find(".rtt-inv-all").prop("checked", $rows.length > 0 && !$rows.find(".rtt-inv-check:not(:checked)").length);
			$f.find("[data-f=allocated]").text(this.money(allocated));
			$f.find("[data-f=ded_head]").text(`(${this.money(ded)})`);
			$f.find("[data-f=ded_row]").toggleClass("hidden", Math.abs(ded) < 0.005).find("[data-f=ded_total]").text(this.money(ded));
			const advance = st.party && left > 0.005 ? left : 0;
			$f.find("[data-f=adv_row]").toggleClass("hidden", !advance).find("[data-f=unallocated]").text(this.money(advance));
			const $s = $f.find("[data-f=summary]");
			if (!st.party) {
				$s.html(`<span class="rtt-muted">${__("Choose the party to continue")}</span>`);
				return;
			}
			const parts = [];
			if (paid.length) parts.push(__("{0} against {1}", [`<b>${this.money(allocated)}</b>`, paid.map(esc).join(", ")]));
			if (left > 0.005) parts.push(__("{0} as advance", [`<b>${this.money(left)}</b>`]));
			if (due_after > 0.005) parts.push(`<span class="rtt-muted">${__("{0} stays due", [this.money(due_after)])}</span>`);
			$s.html(parts.join(" · "));
		}

		ded_render($f) {
			const st = this.pay;
			if (!st) return;
			const $tb = $f.find(".rtt-ded-table tbody").empty();
			st.ded.forEach((row, i) => {
				const $tr = $(`<tr data-id="${row.id}">
					<td class="rtt-muted">${i + 1}</td>
					<td><div class="rtt-linkhost" data-c="account"></div></td>
					<td><div class="rtt-linkhost" data-c="cost_center"></div></td>
					<td><input class="rtt-input rtt-sm" data-c="description" value="${esc(row.description || "")}" placeholder="${__("e.g. Bank charges, TDS")}"></td>
					<td><input class="rtt-input rtt-sm rtt-num" inputmode="decimal" data-c="amount" value="${flt(row.amount) ? this.num(row.amount) : ""}"></td>
					<td><button type="button" class="rtt-x" data-act="ded-del" title="${__("Remove row")}">${ICON.x}</button></td>
				</tr>`).appendTo($tb);
				row.ctrl = this.make_link($tr.find("[data-c=account]"), {
					doctype: "Account",
					value: row.account,
					filters: () => ({ company: this.state.company, is_group: 0 }),
					placeholder: __("Select Account"),
					onchange: (v) => {
						row.account = v || "";
					},
				});
				row.cctrl = this.make_link($tr.find("[data-c=cost_center]"), {
					doctype: "Cost Center",
					value: row.cost_center,
					filters: () => ({ company: this.state.company, is_group: 0 }),
					placeholder: __("Select Cost Center"),
					onchange: (v) => {
						row.cost_center = v || "";
					},
				});
			});
			$f.find(".rtt-ded-note").toggleClass("hidden", !st.ded.length);
			this.pay_summary($f);
		}
		ded_sync() {
			(this.pay ? this.pay.ded : []).forEach((r) => {
				if (r.ctrl) r.account = r.ctrl.get_value() || "";
				if (r.cctrl) r.cost_center = r.cctrl.get_value() || "";
			});
		}
		ded_total() {
			return (this.pay ? this.pay.ded : []).reduce((s, r) => s + flt(r.amount), 0);
		}

		submit_payment($f, t, $btn) {
			const st = this.pay;
			const party = (st.ctrl && st.ctrl.get_value()) || st.party;
			if (!party) return this.flash($f.find("[data-f=party]"), __("Choose the party"));
			if (!this.check_amount($f)) return;
			this.ded_sync();
			const ded_rows = st.ded.filter((r) => r.account || flt(r.amount));
			const bad = ded_rows.find((r) => !r.account || !flt(r.amount));
			if (bad) {
				return this.flash(
					$f.find(`.rtt-ded-table tr[data-id=${bad.id}] [data-c=${bad.account ? "amount" : "account"}]`),
					bad.account ? __("Enter the amount for {0}", [esc(bad.account)]) : __("Choose the account in charges row {0}", [st.ded.indexOf(bad) + 1])
				);
			}
			if (this.pay_amounts($f).party <= 0) return this.flash($f.find(".rtt-ded-table [data-c=amount]").last(), __("Charges and deductions cannot be more than the amount"));
			const doctype = st.party_type === "Customer" ? "Sales Invoice" : "Purchase Invoice";
			const invoices = $f
				.find(".rtt-inv-table tbody tr[data-name]")
				.toArray()
				.filter((tr) => $(tr).find(".rtt-inv-check").is(":checked"))
				.map((tr) => ({ doctype, name: $(tr).attr("data-name") }));
			const acc = (st.acctrl && st.acctrl.get_value()) || "";
			const args = {
				...this.common_args($f, t),
				party_type: st.party_type,
				party,
				invoices: JSON.stringify(invoices),
				mode_of_payment: $f.find("[data-f=mode]").val() || null,
				// only a changed account is sent: otherwise the invoice's / party's own account is used
				party_account: acc && acc !== st.acct_auto ? acc : null,
				deductions: JSON.stringify(
					ded_rows.map((r) => ({ account: r.account, cost_center: r.cost_center || null, description: r.description || null, amount: flt(r.amount) }))
				),
			};
			this.submit_entry(
				$btn,
				"create_payment",
				args,
				__("Creating payment…"),
				(r) => {
					this.save_rule(t, { kind: "payment", party_type: st.party_type, party, label: party });
					const label = (r.invoices || []).length
						? __("Payment {0} created for {1} and reconciled", [r.name, r.invoices.join(", ")])
						: __("Payment {0} created and reconciled", [r.name]);
					this.after_change(t.name, label, [{ doctype: "Payment Entry", name: r.name }], is_partial(r.reconciliation));
				},
				"Payment Entry"
			);
		}

		// ----- Bank Entry (journal)
		form_journal($f, t) {
			const is_in = t.direction === "Receive";
			const rule = this.rule_for(t);
			const jr = rule && (rule.kind === "journal" || (!rule.kind && rule.account)) ? rule : null;
			const contra = (t.detected && t.detected.action) === "Contra Entry";
			const amount = flt(t.unallocated_amount);
			const bank_side = is_in ? "debit" : "credit";
			const other_side = is_in ? "credit" : "debit";
			const st = (this.je = { bank_side, other_side, rows: [] });
			st.rows.push({ id: ++this.seq, account: this.account.account, locked: true, [bank_side]: amount, cost_center: "", remark: "" });
			st.rows.push({ id: ++this.seq, account: (jr && jr.account) || "", [other_side]: amount, cost_center: this.cost_center || "", remark: "" });
			const entry_type = (jr && ENTRY_TYPES.includes(jr.entry_type) && jr.entry_type) || (contra ? "Contra Entry" : "Bank Entry");
			$f.find(".rtt-entry-side").html(`
				${this.dates_html()}
				<div class="rtt-grid g2">
					${this.reference_html(t)}
					${field(
						__("Entry Type"),
						`<select class="rtt-input" data-f="entry_type">${ENTRY_TYPES.map((o) => `<option value="${o}" ${o === entry_type ? "selected" : ""}>${__(o)}</option>`).join("")}</select>`
					)}
				</div>`);
			$f.find(".rtt-entry-main").html(`
				<div class="rtt-sec">
					${jr ? `<div class="rtt-fhint rtt-sec-hint">${ICON.ok} ${__("Account remembered from a similar narration")}</div>` : ""}
					<div class="rtt-gwrap"><table class="rtt-gtable rtt-je-table">
						<colgroup><col style="width:40px"><col style="width:22%"><col style="width:21%"><col style="width:14%"><col><col style="width:128px"><col style="width:128px"><col style="width:40px"></colgroup>
						<thead><tr><th>#</th><th>${__("Party")}</th><th>${req(__("Account"))}</th><th>${__("Cost Center")}</th><th>${__("Remarks")}</th><th class="r">${__("Debit")}</th><th class="r">${__("Credit")}</th><th></th></tr></thead>
						<tbody></tbody>
					</table></div>
					<div class="rtt-je-foot">
						<button type="button" class="btn btn-xs btn-default rtt-addrow" data-act="je-add">${ICON.plus} ${__("Add Row")}</button>
						${
							(this.templates || []).length
								? `<select class="rtt-input rtt-sm rtt-tpl" data-f="template" title="${__("Fill the accounts from a Journal Entry Template")}"><option value="">${__("From Template…")}</option>${this.templates
										.map((tp) => `<option value="${esc(tp.name)}">${esc(tp.name)}</option>`)
										.join("")}</select>`
								: ""
						}
						<span class="rtt-grow"></span>
						<div class="rtt-totals">
							<div><span>${__("Total Debit")}</span><b data-f="dr"></b></div>
							<div><span>${__("Total Credit")}</span><b data-f="cr"></b></div>
						</div>
					</div>
				</div>
				<div class="rtt-entry-bottom">
					<div>${this.remarks_html(__("Remarks"), t.description || "")}</div>
					<div>${this.attach_html()}</div>
				</div>`);
			$f.find("[data-f=summary]").html(`<span data-f="je_status"></span>`);
			this.je_render($f);
			const row_of = (e) => {
				const id = Number($(e.target).closest("tr").attr("data-id"));
				return st.rows.find((r) => r.id === id);
			};
			$f.on("change", "[data-c=party_type]", (e) => {
				const row = row_of(e);
				row.party_type = e.target.value;
				row.party = "";
				this.je_party(row, $(e.target).closest("tr"));
			});
			$f.on("input", ".rtt-je-table [data-c=remark]", (e) => {
				const row = row_of(e);
				if (row) row.remark = e.target.value;
			});
			$f.on("input", ".rtt-je-table [data-c=debit], .rtt-je-table [data-c=credit]", (e) => {
				const row = row_of(e);
				const col = $(e.target).attr("data-c");
				row[col] = pnum(e.target.value);
				if (row.locked) {
					// the bank row sets the amount; with one other row, that row follows it
					if (st.rows.length === 2) {
						const other = st.rows[1];
						other[other_side] = row[col];
						other[bank_side] = 0;
						const $o = $f.find(`.rtt-je-table tr[data-id=${other.id}]`);
						$o.find(`[data-c=${other_side}]`).val(row[col] ? this.num(row[col]) : "");
						$o.find(`[data-c=${bank_side}]`).val("");
					}
				} else if (row[col]) {
					const other = col === "debit" ? "credit" : "debit";
					row[other] = 0;
					$(e.target).closest("tr").find(`[data-c=${other}]`).val("");
				}
				this.je_totals($f);
			});
			$f.on("change", ".rtt-je-table [data-c=debit], .rtt-je-table [data-c=credit]", (e) => {
				const v = pnum(e.target.value);
				e.target.value = v ? this.num(v) : "";
			});
			$f.on("click", "[data-act=je-add]", () => {
				this.je_sync();
				const diff = this.je_diff();
				const row = { id: ++this.seq, account: "", cost_center: this.cost_center || "", remark: "" };
				if (Math.abs(diff) > 0.005) row[diff > 0 ? "credit" : "debit"] = Math.abs(diff);
				st.rows.push(row);
				this.je_render($f);
			});
			$f.on("click", "[data-act=je-del]", (e) => {
				const id = Number($(e.currentTarget).closest("tr").attr("data-id"));
				this.je_sync();
				st.rows = st.rows.filter((r) => r.id !== id);
				this.je_render($f);
			});
			$f.find("[data-f=template]").on("change", (e) => this.je_apply_template($f, e.target.value));
			$f.find("[data-act=submit]").on("click", (e) => this.submit_journal($f, t, $(e.currentTarget)));
			return ".rtt-je-table tbody tr:not(.locked) [data-c=account] input";
		}

		je_render($f) {
			const st = this.je;
			const $tb = $f.find(".rtt-je-table tbody").empty();
			const deletable = st.rows.filter((r) => !r.locked).length > 1;
			const types = ["Customer", "Supplier", "Employee", "Shareholder"];
			st.rows.forEach((row, i) => {
				const money_input = (col) =>
					`<input class="rtt-input rtt-sm rtt-num" inputmode="decimal" data-c="${col}" value="${flt(row[col]) ? this.num(row[col]) : ""}" ${
						row.locked && col !== st.bank_side ? "readonly tabindex='-1'" : ""
					}>`;
				const $tr = $(`<tr data-id="${row.id}" class="${row.locked ? "locked" : ""}">
					<td class="rtt-muted">${i + 1}</td>
					<td>${
						row.locked
							? `<div class="rtt-locked rtt-muted">—</div>`
							: `<div class="rtt-party-cell"><select class="rtt-input rtt-sm" data-c="party_type"><option value="">${__("Type")}</option>${types
									.map((o) => `<option value="${o}" ${o === row.party_type ? "selected" : ""}>${__(o)}</option>`)
									.join("")}</select><div class="rtt-linkhost" data-c="party"></div></div>`
					}</td>
					<td>${row.locked ? `<div class="rtt-locked" title="${__("Bank account of this statement")}">${esc(row.account)}</div>` : `<div class="rtt-linkhost" data-c="account"></div>`}</td>
					<td><div class="rtt-linkhost" data-c="cost_center"></div></td>
					<td><input class="rtt-input rtt-sm" data-c="remark" value="${esc(row.remark || "")}" placeholder="${__("e.g. Bank Charges")}"></td>
					<td>${money_input("debit")}</td>
					<td>${money_input("credit")}</td>
					<td>${!row.locked && deletable ? `<button type="button" class="rtt-x" data-act="je-del" title="${__("Remove row")}">${ICON.x}</button>` : ""}</td>
				</tr>`).appendTo($tb);
				row.cctrl = this.make_link($tr.find("[data-c=cost_center]"), {
					doctype: "Cost Center",
					value: row.cost_center,
					filters: () => ({ company: this.state.company, is_group: 0 }),
					placeholder: __("Select Cost Center"),
					onchange: (v) => {
						row.cost_center = v || "";
					},
				});
				if (!row.locked) {
					row.ctrl = this.make_link($tr.find("[data-c=account]"), {
						doctype: "Account",
						value: row.account,
						filters: () => this.account_filters($f),
						placeholder: __("Select Account"),
						onchange: (v) => {
							row.account = v || "";
						},
					});
					this.je_party(row, $tr);
				}
			});
			this.je_totals($f);
		}

		je_party(row, $tr) {
			const $host = $tr.find("[data-c=party]");
			if (!row.party_type) {
				row.party = "";
				row.pctrl = null;
				$host.html(`<div class="rtt-locked rtt-muted">—</div>`);
				return;
			}
			row.pctrl = this.make_link($host, {
				doctype: row.party_type,
				value: row.party,
				placeholder: __("Select {0}", [__(row.party_type)]),
				onchange: (v) => {
					row.party = v || "";
				},
			});
		}

		account_filters($f) {
			const filters = { company: this.state.company, is_group: 0 };
			if ($f.find("[data-f=entry_type]").val() === "Contra Entry") filters.account_type = ["in", ["Cash", "Bank"]];
			return filters;
		}

		je_sync() {
			(this.je ? this.je.rows : []).forEach((row) => {
				if (row.ctrl) row.account = row.ctrl.get_value() || "";
				if (row.pctrl) row.party = row.pctrl.get_value() || "";
				if (row.cctrl) row.cost_center = row.cctrl.get_value() || "";
			});
		}

		je_diff() {
			return (this.je ? this.je.rows : []).reduce((s, r) => s + flt(r.debit) - flt(r.credit), 0);
		}

		je_totals($f) {
			const rows = this.je ? this.je.rows : [];
			const dr = rows.reduce((s, r) => s + flt(r.debit), 0);
			const cr = rows.reduce((s, r) => s + flt(r.credit), 0);
			$f.find("[data-f=dr]").text(this.money(dr));
			$f.find("[data-f=cr]").text(this.money(cr));
			const diff = dr - cr;
			$f.find("[data-f=je_status]").html(
				Math.abs(diff) < 0.005
					? `<span class="rtt-green">${ICON.ok} ${__("Balanced")}</span>`
					: `<span class="rtt-red">${__("Difference {0}", [this.money(Math.abs(diff))])}</span>`
			);
		}

		je_apply_template($f, name) {
			const tpl = (this.templates || []).find((x) => x.name === name);
			if (!tpl || !(tpl.accounts || []).length) return;
			const st = this.je;
			this.je_sync();
			const amount = flt(st.rows[0][st.bank_side]);
			const others = tpl.accounts.filter((a) => a && a !== this.account.account);
			if (!others.length) return;
			st.rows = [st.rows[0]].concat(
				others.map((account, i) => ({ id: ++this.seq, account, cost_center: this.cost_center || "", remark: "", [st.other_side]: i === 0 ? amount : 0 }))
			);
			this.je_render($f);
		}

		submit_journal($f, t, $btn) {
			const st = this.je;
			this.je_sync();
			const bank_amount = flt(st.rows[0][st.bank_side]);
			if (bank_amount <= 0) return this.flash($f.find(`.rtt-je-table tr.locked [data-c=${st.bank_side}]`), __("Enter an amount greater than zero"));
			const used = st.rows.filter((r) => flt(r.debit) || flt(r.credit));
			const missing = st.rows.find((r) => !r.locked && (flt(r.debit) || flt(r.credit)) && !r.account);
			if (missing) return this.flash($f.find(`.rtt-je-table tr[data-id=${missing.id}] [data-c=account]`), __("Choose the account in row {0}", [st.rows.indexOf(missing) + 1]));
			if (used.length < 2) return this.flash($f.find(".rtt-je-table tbody tr:not(.locked) [data-c=account]").first(), __("Choose the other account"));
			if (Math.abs(this.je_diff()) > 0.005) return this.flash($f.find("[data-f=je_status]"), __("Debit and credit must be equal"));
			const no_party = used.find((r) => r.party_type && !r.party);
			if (no_party) return this.flash($f.find(`.rtt-je-table tr[data-id=${no_party.id}] [data-c=party]`), __("Choose the party in row {0}", [st.rows.indexOf(no_party) + 1]));
			const entry_type = $f.find("[data-f=entry_type]").val();
			const args = {
				...this.common_args($f, t),
				amount: bank_amount,
				entry_type,
				template: $f.find("[data-f=template]").val() || null,
				rows: JSON.stringify(
					used.map((r) => ({
						account: r.account,
						party_type: r.party_type || null,
						party: r.party || null,
						cost_center: r.cost_center || null,
						remark: r.remark || null,
						debit: flt(r.debit),
						credit: flt(r.credit),
					}))
				),
			};
			this.submit_entry(
				$btn,
				"create_bank_entry",
				args,
				__("Creating bank entry…"),
				(r) => {
					const others = used.filter((x) => !x.locked);
					if (others.length === 1) this.save_rule(t, { kind: "journal", entry_type, account: others[0].account, label: others[0].account });
					this.after_change(t.name, __("Journal {0} created and reconciled", [r.name]), [{ doctype: r.doctype || "Journal Entry", name: r.name }], is_partial(r.reconciliation));
				},
				"Journal Entry"
			);
		}

		// ----- Transfer between own bank accounts
		form_transfer($f, t) {
			const is_out = t.direction === "Pay";
			const others = this.accounts.filter((a) => a.name !== this.state.account);
			const rule = this.rule_for(t);
			const remembered = rule && rule.kind === "transfer" && others.some((a) => a.name === rule.other) ? rule.other : "";
			const preset = remembered || (others.length === 1 ? others[0].name : "");
			const st = (this.tr = { touched: false, txn: t.name });
			$f.find(".rtt-entry-side").html(`${this.dates_html()}${this.reference_html(t)}`);
			const card = (a) => `
				<button type="button" class="rtt-tr-card ${a.name === preset ? "active" : ""}" data-acc="${esc(a.name)}">
					${bank_avatar(a)}
					<span class="rtt-tr-card-text"><b class="rtt-ellipsis">${esc(a.name)}</b><span class="rtt-ellipsis">${esc(a.account || a.bank || "")}</span></span>
				</button>`;
			const mine = `<div class="rtt-locked-box rtt-ellipsis" title="${__("Bank account of this statement")}">${esc(this.state.account)}</div>`;
			const pick = `<select class="rtt-input" data-f="other"><option value="">${__("Select Account")}</option>${others
				.map((a) => `<option value="${esc(a.name)}" ${a.name === preset ? "selected" : ""}>${esc(a.name)}${a.bank ? ` · ${esc(a.bank)}` : ""}</option>`)
				.join("")}</select>`;
			$f.find(".rtt-entry-main").html(`
				<div class="rtt-sec">
					<div class="rtt-sec-title">${is_out ? __("Transferred to") : __("Transferred from")}</div>
					${others.length ? `<div class="rtt-tr-cards">${others.map(card).join("")}</div>` : `<div class="rtt-note">${__("There is no other bank account in {0}.", [esc(this.state.company)])}</div>`}
					<div class="rtt-fhint rtt-tr-hint" data-f="pair"></div>
				</div>
				<div class="rtt-sec rtt-tr-flow">
					${field(req(__("Paid From")), is_out ? mine : pick)}
					<span class="rtt-tr-arrow">${ICON.arrow}</span>
					${field(req(__("Paid To")), is_out ? pick : mine)}
				</div>
				<div class="rtt-entry-bottom">
					<div>${this.remarks_html(__("Custom Remarks"), "", __("This will be auto-populated if not set."))}</div>
					<div>${this.attach_html()}</div>
				</div>`);
			const pair = () => (this.cand_meta && this.cand_meta.name === t.name ? this.cand_meta.transfer_pair : null);
			const sync = () => {
				const other = $f.find("[data-f=other]").val();
				$f.find(".rtt-tr-card").each((_, el) => $(el).toggleClass("active", $(el).attr("data-acc") === other));
				const p = pair();
				$f.find("[data-f=pair]").html(
					p && p.bank_account === other
						? `${ICON.ok} ${__("Matching line found in {0} on {1}. It is reconciled too.", [esc(other), user_date(p.date)])}`
						: other
						? `<span class="rtt-muted">${__("If the same amount shows in {0}, that line is reconciled too.", [esc(other)])}</span>`
						: ""
				);
			};
			// the other side of the transfer arrives with the match candidates (maybe after the dialog opens)
			st.on_pair = () => {
				if (this.tr !== st) return;
				const p = pair();
				if (p && !st.touched && !remembered && others.some((a) => a.name === p.bank_account)) $f.find("[data-f=other]").val(p.bank_account);
				sync();
			};
			$f.on("click", ".rtt-tr-card", (e) => {
				st.touched = true;
				$f.find("[data-f=other]").val($(e.currentTarget).attr("data-acc"));
				sync();
			});
			$f.find("[data-f=other]").on("change", () => {
				st.touched = true;
				sync();
			});
			st.on_pair();
			$f.find("[data-act=submit]").on("click", (e) => {
				const other = $f.find("[data-f=other]").val();
				if (!other) return this.flash($f.find("[data-f=other]"), __("Choose the other bank account"));
				const args = { ...this.common_args($f, t), other_bank_account: other, mode_of_payment: this.guess_mode(t) || null };
				this.submit_entry(
					$(e.currentTarget),
					"create_transfer",
					args,
					__("Creating transfer…"),
					(r) => {
						this.save_rule(t, { kind: "transfer", other, label: other });
						this.after_change(
							t.name,
							r.pair ? __("Transfer {0} created. Both bank lines are reconciled.", [r.name]) : __("Transfer {0} created and reconciled", [r.name]),
							[{ doctype: "Payment Entry", name: r.name }],
							is_partial(r.reconciliation)
						);
						if (r.pair) this.refresh_account_counts();
					},
					"Payment Entry"
				);
			});
			return "[data-f=other]";
		}

		// ----- Loan EMI (principal and interest from a Journal Entry Template)
		form_loan($f, t) {
			const templates = this.loan_templates();
			const rule = this.rule_for(t);
			const remembered = rule && rule.kind === "loan" && templates.some((x) => x.name === rule.template) ? rule.template : "";
			const detected = remembered ? "" : this.template_for(t);
			const chosen = remembered || detected || "";
			$f.find(".rtt-entry-side").html(`
				${this.dates_html()}
				<div class="rtt-grid g2">
					${this.reference_html(t)}
					${field(
						req(__("Loan")),
						templates.length
							? `<select class="rtt-input" data-f="template"><option value="">${__("Select loan template")}</option>${templates
									.map((tp) => `<option value="${esc(tp.name)}" ${tp.name === chosen ? "selected" : ""}>${esc(tp.name)}</option>`)
									.join("")}</select>`
							: `<div class="rtt-locked-box">${__("No loan template")}</div>`
					)}
				</div>`);
			if (!templates.length) {
				$f.find(".rtt-entry-main").html(
					this.empty_html(
						__("No loan template for this bank account"),
						__("Create a Journal Entry Template with {0}, the loan account and the interest account. It then appears here.", [esc(this.account.account || __("this bank's account"))])
					)
				);
				$f.find("[data-act=submit]").addClass("hidden");
				return null;
			}
			$f.find(".rtt-entry-main").html(`
				<div class="rtt-sec">
					<div class="rtt-sec-title">${__("EMI split")}</div>
					<div class="rtt-fhint rtt-sec-hint" data-f="tpl_hint"></div>
					<div class="rtt-grid g3">
						${field(req(__("EMI Amount")), `<input class="rtt-input rtt-num" inputmode="decimal" data-f="amount" value="${this.num(t.unallocated_amount)}">`)}
						${field(__("Principal"), `<input class="rtt-input rtt-num" inputmode="decimal" data-f="principal" placeholder="${__("auto")}">`)}
						${field(__("Interest"), `<input class="rtt-input rtt-num" inputmode="decimal" data-f="interest" placeholder="${__("auto")}">`)}
					</div>
					<div class="rtt-fnote">${__("Fill either principal or interest. The other is worked out from the EMI amount.")}</div>
				</div>
				<div class="rtt-entry-bottom">
					<div>${this.remarks_html(__("Remarks"), t.description || "")}</div>
					<div>${this.attach_html()}</div>
				</div>`);
			const hint = () => {
				const tpl = templates.find((x) => x.name === $f.find("[data-f=template]").val());
				if (!tpl) return $f.find("[data-f=tpl_hint]").empty();
				const accs = (tpl.accounts || []).filter((a) => a !== this.account.account);
				const interest = accs.find((a) => /interest/i.test(a));
				const principal = accs.find((a) => a !== interest);
				$f.find("[data-f=tpl_hint]").html(
					`${tpl.name === detected ? `${ICON.ok} ${__("Picked from the narration")} · ` : tpl.name === remembered ? `${ICON.ok} ${__("Same loan as last time")} · ` : ""}<span class="rtt-muted">${__("Principal to {0}", [esc(principal || "—")])}${
						interest ? ` · ${__("Interest to {0}", [esc(interest)])}` : ""
					}</span>`
				);
			};
			hint();
			$f.find("[data-f=template]").on("change", hint);
			const split = (from, to) => {
				const total = pnum($f.find("[data-f=amount]").val());
				const v = pnum($f.find(`[data-f=${from}]`).val());
				$f.find(`[data-f=${to}]`).val(v && v <= total ? this.num(total - v) : "");
			};
			$f.find("[data-f=principal]").on("input", () => split("principal", "interest"));
			$f.find("[data-f=interest]").on("input", () => split("interest", "principal"));
			$f.find("[data-f=amount], [data-f=principal], [data-f=interest]").on("change", (e) => {
				const v = pnum(e.target.value);
				e.target.value = v ? this.num(v) : "";
			});
			$f.find("[data-act=submit]").on("click", (e) => {
				const template = $f.find("[data-f=template]").val();
				if (!template) return this.flash($f.find("[data-f=template]"), __("Choose the loan"));
				if (!this.check_amount($f)) return;
				const args = {
					...this.common_args($f, t),
					entry_type: "Loan",
					template,
					principal_amount: pnum($f.find("[data-f=principal]").val()) || null,
					interest_amount: pnum($f.find("[data-f=interest]").val()) || null,
				};
				this.submit_entry(
					$(e.currentTarget),
					"create_bank_entry",
					args,
					__("Creating loan entry…"),
					(r) => {
						this.save_rule(t, { kind: "loan", template, label: template });
						this.after_change(t.name, __("Loan entry {0} created and reconciled", [r.name]), [{ doctype: r.doctype || "Journal Entry", name: r.name }], is_partial(r.reconciliation));
					},
					"Journal Entry"
				);
			});
			return chosen ? "[data-f=principal]" : "[data-f=template]";
		}

		// ---------------------------------------------------------- remembered choices per narration
		rule_key(t) {
			return words(t.description)
				.filter((w) => w.length > 2 && !/\d/.test(w) && !NOISE.has(w))
				.slice(0, 3)
				.join(" ");
		}
		rule_for(t) {
			const key = this.rule_key(t);
			if (!key) return null;
			try {
				const rules = JSON.parse(localStorage.getItem(RULE_KEY) || "{}");
				return rules[`${this.state.company}::${key}`] || null;
			} catch (e) {
				return null;
			}
		}
		save_rule(t, data) {
			const key = this.rule_key(t);
			if (!key) return;
			try {
				const rules = JSON.parse(localStorage.getItem(RULE_KEY) || "{}");
				rules[`${this.state.company}::${key}`] = data;
				localStorage.setItem(RULE_KEY, JSON.stringify(rules));
			} catch (e) {
				// storage unavailable: the choice is just not remembered
			}
		}

		// ---------------------------------------------------------- reconcile actions
		accept_best(name, $btn) {
			const b = this.state.best[name];
			if (!b) return;
			const p = this.do_reconcile(name, [{ doctype: b.doctype, name: b.name }]);
			return ($btn ? busy($btn, p) : p).catch(noop);
		}

		do_reconcile(txn_name, vouchers) {
			return call("reconcile", { bank_transaction: txn_name, vouchers: JSON.stringify(vouchers) }, { freeze: __("Reconciling…") }).then((r) => {
				const created = (r && r.created) || [];
				const label = created.length
					? __("Payment {0} created for {1} and reconciled", [created[0].name, (created[0].invoices || []).join(", ")])
					: __("Reconciled with {0}", [vouchers.map((v) => v.name).join(", ")]);
				this.after_change(
					txn_name,
					label,
					created.map((c) => ({ doctype: c.doctype, name: c.name })),
					is_partial(r)
				);
			});
		}

		after_change(txn_name, label, created = [], partial = false) {
			const t = this.state.txns.find((x) => x.name === txn_name) || { name: txn_name };
			this.log_activity({ txn: txn_name, label, amount: t.amount, created });
			this.toast(label, () => this.undo(txn_name, created).catch(noop));
			delete this.state.best[txn_name];
			if (this.guess_cache) delete this.guess_cache[txn_name];
			const idx = this.state.txns.findIndex((x) => x.name === txn_name);
			if (!partial && this.state.status === "unreconciled" && idx >= 0) {
				this.state.txns.splice(idx, 1);
				this.state.counts.unreconciled = Math.max(0, this.state.counts.unreconciled - 1);
				this.state.counts.reconciled += 1;
				this.paint_counts();
				this.render_list();
				const next = this.state.txns[Math.min(idx, this.state.txns.length - 1)];
				this.state.selected = null;
				if (next) this.select_txn(next.name);
				else this.render_panel();
			} else {
				this.load_txns().then(() => this.select_txn(txn_name, { force: true, no_scroll: true }));
			}
			this.refresh_summary();
			this.bump_account_count(partial ? 0 : -1);
		}

		bump_account_count(delta) {
			const a = this.account;
			if (!a || !delta) return;
			a.open_count = Math.max(0, (a.open_count || 0) + delta);
			this.render_accounts();
		}

		undo(txn_name, created = []) {
			return call("unreconcile", { bank_transaction: txn_name, cancel_vouchers: JSON.stringify(created) }, { freeze: __("Undoing…") }).then((r) => {
				frappe.show_alert({
					message: r.cancelled && r.cancelled.length ? __("Undone. Cancelled {0}", [r.cancelled.join(", ")]) : __("Reconciliation undone"),
					indicator: "blue",
				});
				this.state.activity = this.state.activity.filter((a) => a.txn !== txn_name);
				this.render_activity();
				this.bump_account_count(1);
				this.refresh_summary();
				if (this.state.tab === "match") {
					this.state.selected = null;
					this.load_txns().then(() => this.select_txn(txn_name, { force: true }));
				} else this.render_tab();
			});
		}

		// ---------------------------------------------------------- auto reconcile
		auto_reconcile(names) {
			if (!this.state.account) return;
			return call(
				"auto_match",
				{
					bank_account: this.state.account,
					from_date: this.state.from,
					to_date: this.state.to,
					names: names ? JSON.stringify(names) : null,
					threshold: this.threshold,
					include_transfers: this.settings.include_transfers ? 1 : 0,
					invoice_payments: this.settings.invoice_payments ? 1 : 0,
				},
				{ freeze: __("Matching bank lines with your books…") }
			)
				.then((r) => {
					(r.matched || []).forEach((m) =>
						this.log_activity({ txn: m.name, label: __("Auto: {0} with {1}", [m.name, m.voucher.name]), amount: m.amount, created: m.voucher.created ? [{ doctype: m.voucher.doctype, name: m.voucher.name }] : [] })
					);
					this.refresh_summary();
					this.refresh_account_counts();
					if (this.state.tab === "match") {
						this.state.selected = null;
						this.load_txns();
					}
					this.show_auto_result(r);
				})
				.catch(noop);
		}

		refresh_account_counts() {
			call("get_init_data", { company: this.state.company })
				.then((d) => {
					this.apply_init(d);
					this.accounts = (d.accounts || []).filter((a) => a.company === this.state.company);
					this.render_accounts();
				})
				.catch(noop);
		}

		show_auto_result(r) {
			const d = new frappe.ui.Dialog({ title: __("Auto Reconcile result"), size: "extra-large" });
			d.$wrapper.addClass("rtt-dialog");
			const tile = (n, label, cls) => `<div class="rtt-tile ${cls}"><div class="rtt-tile-n">${n}</div><div class="rtt-tile-l">${label}</div></div>`;
			const head = (t) =>
				`<span class="rtt-date">${user_date(t.date)}</span><span class="rtt-ellipsis" title="${esc(t.description || "")}">${esc(t.description || "")}</span><b class="${
					t.direction === "Receive" ? "rtt-green" : ""
				}">${t.direction === "Receive" ? "+" : "−"} ${this.money(t.amount)}</b>`;
			const voucher = (v) =>
				`${esc(doc_label(v.doctype))} ${link(v.doctype, v.name)}${v.created ? ` <span class="rtt-tag good">${__("new")}</span>` : ""}${
					v.invoice ? ` <span class="rtt-muted">${__("for")}</span> ${link(v.invoice_doctype, v.invoice)}` : ""
				}`;
			d.$body.html(`
				<div class="rtt">
					<div class="rtt-tiles">
						${tile(r.matched_count, __("Reconciled automatically"), "good")}
						${tile(r.review.length, __("Need your OK (one click)"), "mid")}
						${tile(r.no_match.length, __("Not in books yet"), "low")}
						${r.errors.length ? tile(r.errors.length, __("Could not reconcile"), "bad") : ""}
					</div>
					${
						r.review.length
							? `<div class="rtt-section-title">${__("Need your OK")}<span class="rtt-grow"></span><button class="btn btn-xs btn-primary" data-act="accept-all">${__("Accept all suggestions")}</button></div>
						<div class="rtt-result-list">${r.review
							.map((t) => {
								const s = t.suggestions[0];
								return `<div class="rtt-result-row" data-txn="${esc(t.name)}">${head(t)}<span class="rtt-arrow">${ICON.arrow}</span>
									<span class="rtt-ellipsis">${esc(s.is_invoice ? __(s.doctype) : doc_label(s.doctype))} <b>${esc(s.name)}</b> ${esc(s.party_name || "")}</span>
									<button class="btn btn-xs btn-default" data-act="accept">${s.is_invoice ? __("Pay & Reconcile") : __("Accept")}</button></div>`;
							})
							.join("")}</div>`
							: ""
					}
					${
						r.no_match.length
							? `<div class="rtt-section-title">${__("Not in books yet. Close this and use Create new entry on each line.")}</div>
						<div class="rtt-result-list">${r.no_match
							.slice(0, 50)
							.map((t) => `<div class="rtt-result-row">${head(t)}<span></span><span class="rtt-muted rtt-ellipsis">${esc((t.detected && t.detected.label) || "")}</span><span></span></div>`)
							.join("")}${r.no_match.length > 50 ? `<div class="rtt-muted rtt-pad">${__("and {0} more", [r.no_match.length - 50])}</div>` : ""}</div>`
							: ""
					}
					${
						r.matched.length
							? `<details class="rtt-details"><summary>${__("Show the {0} reconciled lines", [r.matched.length])}</summary><div class="rtt-result-list">${r.matched
									.map((t) => `<div class="rtt-result-row">${head(t)}<span class="rtt-arrow">${ICON.arrow}</span><span class="rtt-ellipsis">${voucher(t.voucher)}</span><span></span></div>`)
									.join("")}</div></details>`
							: ""
					}
					${
						r.errors.length
							? `<div class="rtt-section-title rtt-red">${__("Could not reconcile")}</div><div class="rtt-result-list">${r.errors
									.map((e) => `<div class="rtt-result-row">${head(e)}<span></span><span class="rtt-red rtt-small rtt-ellipsis" title="${esc(e.error)}">${esc(e.error)}</span><span></span></div>`)
									.join("")}</div>`
							: ""
					}
					${!r.processed ? this.empty_html(__("Nothing to reconcile"), __("There are no open bank lines in this period.")) : ""}
				</div>`);
			const accept = (txn, $row) => {
				const t = r.review.find((x) => x.name === txn);
				const s = t.suggestions[0];
				return call("reconcile", { bank_transaction: txn, vouchers: JSON.stringify([{ doctype: s.doctype, name: s.name }]) }).then((res) => {
					$row.addClass("is-done").find("button").replaceWith(`<span class="rtt-green">${ICON.ok}</span>`);
					const created = ((res && res.created) || []).map((c) => ({ doctype: c.doctype, name: c.name }));
					this.log_activity({ txn, label: __("{0} with {1}", [txn, s.name]), amount: t.amount, created });
				});
			};
			d.$body.find("[data-act=accept]").on("click", (e) => {
				const $row = $(e.currentTarget).closest(".rtt-result-row");
				busy($(e.currentTarget), accept($row.attr("data-txn"), $row)).catch(noop);
			});
			d.$body.find("[data-act=accept-all]").on("click", async (e) => {
				$(e.currentTarget).prop("disabled", true);
				for (const el of d.$body.find(".rtt-result-row[data-txn]").toArray()) {
					const $row = $(el);
					if ($row.hasClass("is-done")) continue;
					try {
						await accept($row.attr("data-txn"), $row);
					} catch (err) {
						$row.find("button").replaceWith(`<span class="rtt-red">${__("Failed")}</span>`);
					}
				}
			});
			d.onhide = () => {
				this.refresh_summary();
				this.refresh_account_counts();
				if (this.state.tab === "match") this.load_txns();
			};
			d.show();
		}

		// ============================================================ RECONCILIATION STATEMENT (BRS)
		render_statement() {
			this.$body.html(`<div class="rtt-skel rtt-skel-tall"></div>`);
			const acct = this.state.account;
			call("get_reconciliation_statement", { bank_account: acct, to_date: this.state.to })
				.then((s) => {
					if (this.state.tab !== "statement" || acct !== this.state.account) return;
					this.statement = s;
					const deposits = s.rows.filter((r) => flt(r.debit) > 0);
					const payments = s.rows.filter((r) => flt(r.credit) > 0);
					const inc = flt(s.incorrectly_cleared);
					const line = (label, value, cls = "") => `<div class="rtt-brs-line ${cls}"><span>${label}</span><b>${value}</b></div>`;
					const count = (n) => (n ? ` <span class="rtt-muted">(${n})</span>` : "");
					const diff =
						s.difference == null
							? `<span class="rtt-muted">${__("Enter the bank balance to see the difference")}</span>`
							: Math.abs(s.difference) < 0.005
							? `<span class="rtt-green">${ICON.ok} ${__("Books agree with the bank")}</span>`
							: `<span class="rtt-red">${this.money(s.difference)}</span>`;
					const statement_balance =
						s.statement_balance == null
							? `<a class="rtt-set" data-act="set-statement">${__("Enter balance")}</a>`
							: `<a class="rtt-set" data-act="set-statement" title="${__("Change")}">${this.money(s.statement_balance)}</a>`;
					this.$body.html(`
						<div class="rtt-stmt">
							<div class="rtt-stmt-head">
								<div>
									<div class="rtt-stmt-title">${__("Bank Reconciliation Statement")}</div>
									<div class="rtt-muted">${esc(this.state.account)} · ${esc(s.gl_account)} · ${__("as on {0}", [user_date(s.to_date)])}</div>
								</div>
								<div class="rtt-grow"></div>
								<button class="btn btn-default btn-sm" data-act="export">${__("Export")}</button>
								<button class="btn btn-default btn-sm" data-act="print" title="Ctrl + P">${__("Print")}</button>
							</div>
							<div class="rtt-brs">
								${line(__("Balance as per books"), this.money(s.gl_balance), "strong")}
								${line(__("Less: Deposits not yet credited by the bank") + count(deposits.length), this.money(s.outstanding_debit), "sub")}
								${line(__("Add: Payments not yet debited by the bank") + count(payments.length), this.money(s.outstanding_credit), "sub")}
								${inc ? line(inc > 0 ? __("Add: Cleared by the bank, entered later in books") : __("Less: Cleared by the bank, entered later in books"), this.money(Math.abs(inc)), "sub") : ""}
								${line(__("Balance as per bank (calculated)"), this.money(s.calculated_balance), "total")}
								${line(__("Balance as per bank statement"), statement_balance)}
								${line(__("Difference"), diff, "diff")}
							</div>
							${this.brs_table(__("Deposits not yet credited by the bank"), deposits, "debit")}
							${this.brs_table(__("Payments not yet debited by the bank"), payments, "credit")}
							${!s.rows.length ? this.empty_html(__("Nothing outstanding"), __("Every entry in the books is cleared by the bank.")) : ""}
						</div>`);
					this.$body.find("[data-act=export]").on("click", () => this.export_statement());
					this.$body.find("[data-act=print]").on("click", () => this.print_statement());
				})
				.catch(() => this.$body.html(this.empty_html(__("Could not load the statement"), __("Please try again."))));
		}

		brs_table(title, rows, col) {
			if (!rows.length) return "";
			const cleared = rows.some((r) => r.clearance_date);
			const total = rows.reduce((s, r) => s + flt(r[col]), 0);
			return `
				<div class="rtt-table-head"><div class="rtt-section-title">${title} <span class="rtt-muted">(${rows.length})</span></div></div>
				<div class="rtt-table-wrap rtt-brs-table"><table class="rtt-table">
					<thead><tr><th>${__("Date")}</th><th>${__("Voucher")}</th><th>${__("Party / Account")}</th><th>${__("Reference")}</th><th>${__("Ref. Date")}</th>${
				cleared ? `<th>${__("Cleared on")}</th>` : ""
			}<th class="r">${__("Amount")}</th></tr></thead>
					<tbody>${rows
						.map(
							(r) => `<tr><td>${user_date(r.posting_date)}</td><td><span class="rtt-muted">${esc(doc_label(r.payment_document))}</span> ${link(r.payment_document, r.payment_entry)}</td>
							<td>${esc(r.against_account || "")}</td><td>${esc(r.reference_no || "")}</td><td>${user_date(r.ref_date)}</td>${cleared ? `<td>${user_date(r.clearance_date)}</td>` : ""}
							<td class="r">${this.money(r[col])}</td></tr>`
						)
						.join("")}</tbody>
					<tfoot><tr><td colspan="${cleared ? 6 : 5}">${__("Total")}</td><td class="r">${this.money(total)}</td></tr></tfoot>
				</table></div>`;
		}

		export_statement() {
			const s = this.statement;
			if (!s) return;
			const row = (r, col) => [r.posting_date, r.payment_document, r.payment_entry, r.against_account, r.reference_no, r.ref_date, r.clearance_date, r[col]];
			const head = [__("Date"), __("Voucher Type"), __("Voucher"), __("Party / Account"), __("Reference"), __("Ref. Date"), __("Cleared on"), __("Amount")];
			const data = [
				[__("Bank Reconciliation Statement"), this.state.account, s.gl_account, __("as on {0}", [s.to_date])],
				[],
				[__("Balance as per books"), s.gl_balance],
				[__("Less: Deposits not yet credited by the bank"), s.outstanding_debit],
				[__("Add: Payments not yet debited by the bank"), s.outstanding_credit],
				[__("Cleared by the bank, entered later in books"), s.incorrectly_cleared],
				[__("Balance as per bank (calculated)"), s.calculated_balance],
				[__("Balance as per bank statement"), s.statement_balance == null ? "" : s.statement_balance],
				[__("Difference"), s.difference == null ? "" : s.difference],
				[],
				[__("Deposits not yet credited by the bank")],
				head,
				...s.rows.filter((r) => flt(r.debit) > 0).map((r) => row(r, "debit")),
				[],
				[__("Payments not yet debited by the bank")],
				head,
				...s.rows.filter((r) => flt(r.credit) > 0).map((r) => row(r, "credit")),
			];
			frappe.tools.downloadify(data, null, `BRS_${this.state.account}_${s.to_date}`);
		}

		print_statement() {
			const el = this.$body.find(".rtt-stmt")[0];
			if (el) this.print_area(el, __("Bank Reconciliation Statement"));
		}

		print_area(el, title) {
			const w = window.open("", "_blank");
			if (!w) return frappe.msgprint(__("Allow pop-ups for this site to print."));
			const css = Array.from(document.querySelectorAll("style,link[rel=stylesheet]"))
				.map((n) => n.outerHTML)
				.join("");
			w.document.write(`<html><head><title>${esc(title)}</title>${css}</head><body class="rtt-print"><div class="rtt">${el.outerHTML}</div></body></html>`);
			w.document.close();
			setTimeout(() => w.print(), 600);
		}

		// ============================================================ CLEARANCE REPORT (incl. needs correction)
		// ============================================================ TRANSACTIONS (every bank line of the period)
		render_transactions() {
			const ts = (this.tx = this.tx || { status: "all", search: "", direction: "all", rows: [] });
			this.$body.html(`
				<div class="rtt-tx">
					<div class="rtt-filters rtt-tx-filters">
						<div class="rtt-search-wrap">${ICON.search}<input class="rtt-input rtt-tx-search" placeholder="${__("Search")}" title="${esc(__("Search narration, reference or party"))}" value="${esc(ts.search)}"><span class="rtt-results"><b class="rtt-tx-n">0</b> ${__("results")}</span></div>
						<label class="rtt-sel-wrap" title="${esc(__("Status"))}">${ICON.list}<select class="rtt-input rtt-tx-status">
							<option value="all">${__("All")}</option>
							<option value="unreconciled" ${ts.status === "unreconciled" ? "selected" : ""}>${__("Unreconciled")}</option>
							<option value="reconciled" ${ts.status === "reconciled" ? "selected" : ""}>${__("Reconciled")}</option>
						</select>${ICON.down}</label>
						<label class="rtt-sel-wrap" title="${esc(__("Money in or out"))}">${ICON.inout}<select class="rtt-input rtt-tx-direction">
							<option value="all">${__("All")}</option>
							<option value="in" ${ts.direction === "in" ? "selected" : ""}>${__("Money in")}</option>
							<option value="out" ${ts.direction === "out" ? "selected" : ""}>${__("Money out")}</option>
						</select>${ICON.down}</label>
					</div>
					<div class="rtt-tx-table"></div>
				</div>`);
			const $t = this.$body.find(".rtt-tx");
			$t.find(".rtt-tx-search").on(
				"input",
				frappe.utils.debounce((e) => {
					ts.search = e.target.value;
					this.tx_load();
				}, 300)
			);
			$t.find(".rtt-tx-status").on("change", (e) => {
				ts.status = e.target.value;
				this.tx_load();
			});
			$t.find(".rtt-tx-direction").on("change", (e) => {
				ts.direction = e.target.value;
				this.tx_load();
			});
			$t.on("click", "[data-act=tx-undo]", (e) => {
				e.stopPropagation();
				busy($(e.currentTarget), this.undo($(e.currentTarget).attr("data-name"))).catch(noop);
			});
			$t.on("click", "tr[data-open]", (e) => {
				if ($(e.target).closest("a, button").length) return;
				this.open_in_match($(e.currentTarget).attr("data-open"));
			});
			$t.on("click", "[data-act=tx-more]", (e) => busy($(e.currentTarget), this.tx_load(true)).catch(noop));
			this.tx_load();
		}

		tx_load(append = false) {
			const ts = this.tx;
			if (!append) ts.start = 0;
			const $box = this.$body.find(".rtt-tx-table");
			if (!append) $box.html(`<div class="rtt-skel rtt-skel-tall"></div>`);
			const token = (this.tx_token = (this.tx_token || 0) + 1);
			return call("get_transactions", {
				bank_account: this.state.account,
				from_date: this.state.from,
				to_date: this.state.to,
				status: ts.status,
				direction: ts.direction,
				search: ts.search,
				start: ts.start,
				page_length: 500,
			})
				.then((r) => {
					if (token !== this.tx_token || this.state.tab !== "transactions") return;
					ts.rows = (append ? ts.rows : []).concat(r.transactions);
					ts.start = r.start + r.transactions.length;
					ts.has_more = r.transactions.length === r.page_length;
					this.$body.find(".rtt-tx-n").text(cint((r.counts || {})[ts.status]));
					this.tx_render();
				})
				.catch(() => {
					if (!append) $box.html(this.empty_html(__("Could not load bank lines"), __("Please try again.")));
				});
		}

		tx_render() {
			const ts = this.tx;
			const $box = this.$body.find(".rtt-tx-table");
			if (!ts.rows.length) {
				$box.html(this.empty_html(__("No bank lines"), __("Nothing matches these filters in the selected period.")));
				return;
			}
			const status = (t) =>
				t.is_reconciled
					? `<span class="rtt-pill rtt-pill-green">${__("Reconciled")}</span>`
					: flt(t.unallocated_amount) < flt(t.amount) - 0.005
					? `<span class="rtt-pill rtt-pill-amber">${__("Partly reconciled")}</span>`
					: `<span class="rtt-pill rtt-pill-red">${__("Unreconciled")}</span>`;
			$box.html(`
				<div class="rtt-table-wrap rtt-tx-wrap"><table class="rtt-table rtt-tx-tbl">
				<thead><tr><th>${__("Date")}</th><th>${__("Description")}</th><th>${__("Reference")}</th><th class="r">${__("Money in")}</th><th class="r">${__(
					"Money out"
				)}</th><th>${__("Status")}</th><th>${__("Matched with")}</th><th></th></tr></thead>
				<tbody>${ts.rows
					.map((t) => {
						const is_in = t.direction === "Receive";
						const open = !t.is_reconciled;
						return `<tr ${open ? `data-open="${esc(t.name)}" class="rtt-tx-open" title="${esc(__("Open in Match and Reconcile"))}"` : ""}>
							<td>${user_date(t.date)}</td>
							<td class="rtt-tx-desc">${esc(t.description || "")}</td>
							<td class="rtt-tx-ref" title="${esc(t.reference_number || t.transaction_id || "")}">${esc(t.reference_number || t.transaction_id || "")}</td>
							<td class="r rtt-green">${is_in ? this.money(t.amount) : ""}</td>
							<td class="r">${is_in ? "" : this.money(t.amount)}</td>
							<td>${status(t)}</td>
							<td class="rtt-tx-v">${this.vouchers_html(t.vouchers)}</td>
							<td class="r">${
								t.is_reconciled || flt(t.allocated_amount) > 0
									? `<button class="btn btn-xs btn-default" data-act="tx-undo" data-name="${esc(t.name)}">${__("Undo")}</button>`
									: `<span class="rtt-tx-go">${ICON.right}</span>`
							}</td>
						</tr>`;
					})
					.join("")}</tbody></table></div>
				${ts.has_more ? `<button class="btn btn-default btn-sm rtt-more" data-act="tx-more">${__("Load more")}</button>` : ""}`);
		}

		// a line picked on the Transactions tab opens on Match and Reconcile, filters cleared so it is in the list
		open_in_match(name) {
			Object.assign(this.state, { status: "unreconciled", search: "", amount: "", direction: "all" });
			this.pending_select = name;
			this.set_tab("match");
		}

		// ============================================================ INCORRECTLY CLEARED
		render_incorrect() {
			this.$body.html(`<div class="rtt-skel rtt-skel-tall"></div>`);
			call("get_incorrectly_cleared", { bank_account: this.state.account, from_date: this.state.from, to_date: this.state.to })
				.then((ic) => {
					if (this.state.tab !== "incorrect") return;
					this.$body.html(`
						<p class="rtt-lead">${__("Payments and journals posted to {0} from {1} to {2} that are marked as cleared but do not agree with the bank statement.", [
							`<b>${esc(this.account.account)}</b>`,
							`<b>${user_date(this.state.from)}</b>`,
							`<b>${user_date(this.state.to)}</b>`,
						])}</p>
						<div class="rtt-clr-table"></div>`);
					this.draw_incorrect((ic && ic.rows) || []);
				})
				.catch(() => this.$body.html(this.empty_html(__("Could not load the report"), __("Please try again."))));
		}

		// ============================================================ CLEARANCE SUMMARY
		render_clearance() {
			this.$body.html(`<div class="rtt-skel rtt-skel-tall"></div>`);
			if (!this.clr_filter || this.clr_filter === "incorrect") this.clr_filter = "total";
			const args = { bank_account: this.state.account, from_date: this.state.from, to_date: this.state.to };
			Promise.all([call("get_clearance_summary", args), call("get_incorrectly_cleared", args).catch(() => ({ rows: [] }))])
				.then(([r, ic]) => {
					if (this.state.tab !== "clearance") return;
					const s = r.summary;
					const bad = (ic && ic.rows) || [];
					const tile = (k, label, n, amt, cls) =>
						`<button class="rtt-tile ${cls} ${this.clr_filter === k ? "active" : ""}" data-f="${k}"><div class="rtt-tile-n">${n}</div><div class="rtt-tile-l">${label}</div>${
							amt != null ? `<div class="rtt-tile-a">${this.money(amt)}</div>` : ""
						}</button>`;
					this.$body.html(`
						<p class="rtt-lead">${__("Payments and journals posted to {0} from {1} to {2}, and when the bank cleared them.", [
							`<b>${esc(this.account.account)}</b>`,
							`<b>${user_date(this.state.from)}</b>`,
							`<b>${user_date(this.state.to)}</b>`,
						])}${s.avg_days_to_clear != null ? ` ${__("On average the bank clears an entry in {0} days.", [`<b>${s.avg_days_to_clear}</b>`])}` : ""}</p>
						<div class="rtt-tiles rtt-tiles-click">
							${tile("total", __("All entries"), s.total.count, s.total.amount, "")}
							${tile("cleared", __("Cleared"), s.cleared.count, s.cleared.amount, "good")}
							${tile("cleared_later", __("Cleared after this period"), s.cleared_later.count, s.cleared_later.amount, "info")}
							${tile("not_cleared", __("Not cleared yet"), s.not_cleared.count, s.not_cleared.amount, "mid")}
							${tile("incorrect", __("Needs correction"), bad.length, null, bad.length ? "bad" : "")}
						</div>
						<div class="rtt-clr-table"></div>`);
					const draw = () => this.draw_clearance(r.rows);
					this.$body.find(".rtt-tile[data-f]").on("click", (e) => {
						// the entries that need correction have their own tab, as in v16
						if ($(e.currentTarget).attr("data-f") === "incorrect") return this.set_tab("incorrect");
						this.clr_filter = $(e.currentTarget).attr("data-f");
						this.$body.find(".rtt-tile").removeClass("active");
						$(e.currentTarget).addClass("active");
						draw();
					});
					draw();
				})
				.catch(() => this.$body.html(this.empty_html(__("Could not load the report"), __("Please try again."))));
		}

		draw_clearance(all) {
			const f = this.clr_filter;
			const rows = all.filter((x) => f === "total" || x.status === f);
			const status = {
				cleared: ["rtt-pill-green", __("Cleared")],
				cleared_later: ["rtt-pill-blue", __("Cleared after period")],
				not_cleared: ["rtt-pill-amber", __("Not cleared")],
			};
			this.$body.find(".rtt-clr-table").html(`
				<div class="rtt-table-wrap"><table class="rtt-table">
				<thead><tr><th>${__("Date")}</th><th>${__("Voucher")}</th><th>${__("Party / Account")}</th><th>${__("Reference")}</th><th class="r">${__("In")}</th><th class="r">${__("Out")}</th><th>${__(
				"Cleared on"
			)}</th><th class="r">${__("Days")}</th><th>${__("Bank line")}</th><th>${__("Status")}</th></tr></thead>
				<tbody>${
					rows
						.map((x) => {
							const [cls, label] = status[x.status] || ["", x.status];
							return `<tr><td>${user_date(x.posting_date)}</td><td>${link(x.doctype, x.name)}</td><td>${esc(x.against || "")}</td><td>${esc(x.reference_no || "")}</td>
								<td class="r rtt-green">${x.debit ? this.money(x.debit) : ""}</td><td class="r">${x.credit ? this.money(x.credit) : ""}</td>
								<td>${user_date(x.clearance_date)}</td><td class="r">${x.days_to_clear == null ? "" : x.days_to_clear}</td>
								<td>${x.bank_transaction ? link("Bank Transaction", x.bank_transaction) : ""}</td><td><span class="rtt-pill ${cls}">${label}</span></td></tr>`;
						})
						.join("") || `<tr><td colspan="10">${this.empty_html(__("No entries"), "")}</td></tr>`
				}</tbody></table></div>`);
		}

		draw_incorrect(rows) {
			const $t = this.$body.find(".rtt-clr-table");
			if (!rows.length) {
				$t.html(this.empty_html(__("Nothing needs correction"), __("Every cleared entry in this period is backed by a bank statement line.")));
				return;
			}
			$t.html(`
				<div class="rtt-note rtt-note-warn">${__(
					"These entries are marked as cleared but do not agree with the bank statement. Reset them and they show up again for matching."
				)}</div>
				<div class="rtt-table-head"><span class="rtt-grow"></span><button class="btn btn-danger btn-sm" data-act="reset" disabled>${__("Reset clearance")}</button></div>
				<div class="rtt-table-wrap"><table class="rtt-table">
				<thead><tr><th><input type="checkbox" class="rtt-ic-all" title="${__("Select all")}"></th><th>${__("Date")}</th><th>${__("Voucher")}</th><th>${__("Party / Account")}</th><th class="r">${__(
				"Amount"
			)}</th><th>${__("Cleared on")}</th><th>${__("Bank line")}</th><th>${__("Problem")}</th></tr></thead>
				<tbody>${rows
					.map(
						(x) => `<tr><td><input type="checkbox" class="rtt-ic" data-doctype="${esc(x.doctype)}" data-name="${esc(x.name)}"></td><td>${user_date(x.posting_date)}</td><td>${link(x.doctype, x.name)}</td>
						<td>${esc(x.against || "")}</td><td class="r ${x.amount >= 0 ? "rtt-green" : ""}">${this.money(Math.abs(x.amount))}</td><td>${user_date(x.clearance_date)}</td>
						<td>${x.bank_transaction ? link("Bank Transaction", x.bank_transaction) : "—"}</td><td>${x.reasons.map((m) => `<span class="rtt-pill rtt-pill-red">${esc(m)}</span>`).join(" ")}</td></tr>`
					)
					.join("")}</tbody></table></div>`);
			const $btn = $t.find("[data-act=reset]");
			const upd = () => {
				const n = $t.find(".rtt-ic:checked").length;
				$btn.prop("disabled", !n).text(n ? __("Reset clearance ({0})", [n]) : __("Reset clearance"));
			};
			$t.find(".rtt-ic-all").on("change", (e) => {
				$t.find(".rtt-ic").prop("checked", e.target.checked);
				upd();
			});
			$t.find(".rtt-ic").on("change", upd);
			$btn.on("click", () => {
				const vouchers = $t
					.find(".rtt-ic:checked")
					.toArray()
					.map((el) => ({ doctype: $(el).attr("data-doctype"), name: $(el).attr("data-name") }));
				frappe.confirm(__("Remove the clearance date from {0} entries? They will show as not cleared and can be matched again.", [vouchers.length]), () =>
					call("reset_clearance", { vouchers: JSON.stringify(vouchers) }, { freeze: __("Resetting…") })
						.then((res) => {
							frappe.show_alert({ message: __("{0} entries reset", [res.reset.length]), indicator: "green" });
							this.refresh_summary();
							this.render_tab();
						})
						.catch(noop)
				);
			});
		}

		// ============================================================ IMPORT
		open_import() {
			if (!this.state.account) return;
			const d = new frappe.ui.Dialog({ title: __("Import Bank Statement"), size: "extra-large" });
			d.$wrapper.addClass("rtt-dialog");
			const imp = { file_url: null, preview: null, mapping: null };
			const account_options = this.accounts
				.map((a) => `<option value="${esc(a.name)}" ${a.name === this.state.account ? "selected" : ""}>${esc(a.name)}${a.bank ? ` · ${esc(a.bank)}` : ""}</option>`)
				.join("");
			d.$body.html(`
				<div class="rtt rtt-import">
					<div class="rtt-import-main">
						<label class="rtt-label">${__("Bank Account")}</label>
						<select class="rtt-input rtt-imp-account">${account_options}</select>
						<label class="rtt-label">${__("Bank Statement")} <span class="rtt-muted">(${__("CSV, XLSX or XLS, as downloaded from net banking")})</span></label>
						<div class="rtt-drop" role="button" tabindex="0">
							<input type="file" accept=".csv,.xlsx,.xls,.txt" class="rtt-file hidden">
							${ICON.upload}<div><b>${__("Drop the statement file here, or click to choose")}</b></div>
							<div class="rtt-muted rtt-small">${__("Columns (Date, Narration, Withdrawal, Deposit, Balance, Ref) are found automatically. Lines imported before are skipped.")}</div>
						</div>
						<div class="rtt-imp-preview"></div>
					</div>
					<div class="rtt-import-side">
						<div class="rtt-section-title">${__("Previous Imports")}</div>
						<div class="rtt-imp-history"><div class="rtt-muted">${__("Loading…")}</div></div>
					</div>
				</div>`);
			const $b = d.$body;
			const account = () => $b.find(".rtt-imp-account").val();
			const load_history = () =>
				call("get_previous_imports", { bank_account: account() })
					.then((rows) => {
						$b.find(".rtt-imp-history").html(
							rows.length
								? rows
										.map(
											(h) => `<div class="rtt-hist"><div><b>${esc(h.file_name || __("Statement"))}</b></div>
										<div class="rtt-small">${user_date(h.from_date)} – ${user_date(h.to_date)}</div>
										<div class="rtt-small">${__("{0} imported · {1} skipped", [h.created, h.duplicates])}</div>
										<div class="rtt-muted rtt-small">${esc(h.by)} · ${frappe.datetime.comment_when ? frappe.datetime.comment_when(h.on) : esc(h.on)}</div></div>`
										)
										.join("")
								: `<div class="rtt-muted">${__("No statements imported yet")}</div>`
						);
					})
					.catch(noop);
			load_history();
			$b.find(".rtt-imp-account").on("change", () => {
				load_history();
				if (imp.file_url) preview();
			});
			const $drop = $b.find(".rtt-drop");
			$drop.on("click keydown", (e) => {
				if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
				$b.find(".rtt-file")[0].click();
			});
			$drop.on("dragover", (e) => {
				e.preventDefault();
				$drop.addClass("over");
			});
			$drop.on("dragleave", () => $drop.removeClass("over"));
			$drop.on("drop", (e) => {
				e.preventDefault();
				$drop.removeClass("over");
				const f = e.originalEvent.dataTransfer.files[0];
				if (f) upload(f);
			});
			$b.find(".rtt-file").on("change", (e) => e.target.files[0] && upload(e.target.files[0]));

			const upload = (file) => {
				$drop.find("b").first().text(__("Uploading {0}…", [file.name]));
				const fd = new FormData();
				fd.append("file", file, file.name);
				fd.append("is_private", 1);
				fd.append("folder", "Home/Attachments");
				fd.append("doctype", "Bank Account");
				fd.append("docname", account());
				fetch("/api/method/upload_file", { method: "POST", body: fd, headers: { "X-Frappe-CSRF-Token": frappe.csrf_token, Accept: "application/json" } })
					.then((r) => r.json().then((j) => ({ ok: r.ok, j })))
					.then(({ ok, j }) => {
						if (!ok || !j.message) throw new Error("upload failed");
						imp.file_url = j.message.file_url;
						$drop.find("b").first().html(`${ICON.ok} ${esc(file.name)} <span class="rtt-muted">${__("(click to change)")}</span>`);
						imp.mapping = null;
						preview();
					})
					.catch(() => $drop.find("b").first().html(`<span class="rtt-red">${__("Upload failed. Please try again.")}</span>`));
			};

			const preview = () => {
				const $p = $b.find(".rtt-imp-preview");
				$p.html(`<div class="rtt-skel rtt-skel-tall"></div>`);
				call("preview_statement", { file_url: imp.file_url, bank_account: account(), mapping: imp.mapping ? JSON.stringify(imp.mapping) : null })
					.then((p) => {
						imp.preview = p;
						imp.mapping = p.mapping;
						const fields = [
							["date", __("Date")],
							["description", __("Narration")],
							["reference", __("Reference")],
							["withdrawal", __("Withdrawal")],
							["deposit", __("Deposit")],
							["amount", __("Amount (one column)")],
							["type", __("Dr / Cr column")],
							["balance", __("Balance")],
						];
						$p.html(`
							<div class="rtt-tiles">
								<div class="rtt-tile good"><div class="rtt-tile-n">${p.new}</div><div class="rtt-tile-l">${__("new lines to import")}</div></div>
								<div class="rtt-tile"><div class="rtt-tile-n">${p.duplicates}</div><div class="rtt-tile-l">${__("already imported (skipped)")}</div></div>
								<div class="rtt-tile"><div class="rtt-tile-n">${user_date(p.from_date)} – ${user_date(p.to_date)}</div><div class="rtt-tile-l">${__("statement period")}</div></div>
								<div class="rtt-tile"><div class="rtt-tile-n rtt-green">${this.money(p.total_in)}</div><div class="rtt-tile-l">${__("money in")}</div></div>
								<div class="rtt-tile"><div class="rtt-tile-n">${this.money(p.total_out)}</div><div class="rtt-tile-l">${__("money out")}</div></div>
								${p.closing_balance != null ? `<div class="rtt-tile"><div class="rtt-tile-n">${this.money(p.closing_balance)}</div><div class="rtt-tile-l">${__("closing balance (saved for you)")}</div></div>` : ""}
							</div>
							<details class="rtt-details"><summary>${__("Columns found in the file (change only if something looks wrong)")}</summary>
							<div class="rtt-mapping">${fields
								.map(
									([k, l]) => `<label>${l}<select class="rtt-input" data-map="${k}"><option value="-1">—</option>${p.header
										.map((h, i) => `<option value="${i}" ${p.mapping[k] === i ? "selected" : ""}>${esc(h || __("Column {0}", [i + 1]))}</option>`)
										.join("")}</select></label>`
								)
								.join("")}</div></details>
							<div class="rtt-table-wrap rtt-imp-table"><table class="rtt-table">
								<thead><tr><th>${__("Date")}</th><th>${__("Narration")}</th><th>${__("Reference")}</th><th class="r">${__("Withdrawal")}</th><th class="r">${__("Deposit")}</th><th class="r">${__(
							"Balance"
						)}</th><th></th></tr></thead>
								<tbody>${p.rows
									.slice(0, 100)
									.map(
										(r) => `<tr class="${r.duplicate ? "rtt-dup" : ""}"><td>${user_date(r.date)}</td><td class="rtt-wrap-cell">${esc(r.description)}</td><td>${esc(r.reference_number || "")}</td>
									<td class="r">${r.withdrawal ? this.money(r.withdrawal) : ""}</td><td class="r rtt-green">${r.deposit ? this.money(r.deposit) : ""}</td>
									<td class="r">${r.balance != null ? this.money(r.balance) : ""}</td><td>${r.duplicate ? `<span class="rtt-pill">${__("skip")}</span>` : ""}</td></tr>`
									)
									.join("")}</tbody></table>
								${p.total > 100 ? `<div class="rtt-muted rtt-small rtt-pad">${__("Showing the first 100 of {0} lines", [p.total])}</div>` : ""}
							</div>
							<label class="rtt-check-row"><input type="checkbox" class="rtt-imp-auto" checked> <span>${__("Reconcile sure matches right after the import")}</span></label>`);
						$p.find("[data-map]").on("change", (e) => {
							imp.mapping[$(e.target).attr("data-map")] = cint(e.target.value);
							preview();
						});
						d.set_primary_action(__("Import {0} lines", [p.new]), () => do_import());
						d.get_primary_btn().prop("disabled", !p.new);
					})
					.catch(() => $p.html(""));
			};

			const do_import = () => {
				call(
					"import_statement",
					{
						file_url: imp.file_url,
						bank_account: account(),
						mapping: JSON.stringify(imp.mapping),
						auto_reconcile: $b.find(".rtt-imp-auto").is(":checked") ? 1 : 0,
						threshold: this.threshold,
						include_transfers: this.settings.include_transfers ? 1 : 0,
						invoice_payments: this.settings.invoice_payments ? 1 : 0,
					},
					{ freeze: __("Importing the statement and matching…") }
				)
					.then((r) => {
						d.hide();
						frappe.show_alert({ message: __("{0} lines imported, {1} skipped", [r.created, r.duplicates]), indicator: "green" });
						if (account() !== this.state.account) this.state.account = account();
						if (r.from_date && (r.from_date < this.state.from || r.to_date > this.state.to)) {
							this.state.from = r.from_date < this.state.from ? r.from_date : this.state.from;
							this.state.to = r.to_date > this.state.to ? r.to_date : this.state.to;
							this.update_range_label();
						}
						this.set_tab("match");
						this.refresh_account_counts();
						this.save_prefs();
						this.refresh_summary();
						if (r.auto) this.show_auto_result(r.auto);
						if (r.errors && r.errors.length)
							frappe.msgprint({
								title: __("Some lines could not be imported"),
								message: r.errors.map((e) => `${__("Row {0}", [e.row])}: ${esc(e.error)}`).join("<br>"),
								indicator: "orange",
							});
					})
					.catch(noop);
			};
			d.show();
		}

		// ============================================================ activity / toasts / keys
		log_activity(a) {
			this.state.activity.unshift({ ...a, at: new Date() });
			this.state.activity = this.state.activity.slice(0, 100);
			this.$root.find(".rtt-badge-dot").removeClass("hidden");
			this.render_activity();
		}

		toggle_activity() {
			const $d = this.$root.find(".rtt-drawer");
			$d.toggleClass("hidden");
			this.$root.find(".rtt-badge-dot").addClass("hidden");
			this.render_activity();
		}

		render_activity() {
			const $d = this.$root.find(".rtt-drawer");
			if ($d.hasClass("hidden")) return;
			const total = this.state.activity.reduce((s, a) => s + flt(a.amount), 0);
			$d.html(`
				<div class="rtt-drawer-head"><b>${__("Reconciled in this session")}</b><span class="rtt-grow"></span><button class="rtt-x rtt-close" title="${__("Close")}">${ICON.x}</button></div>
				<div class="rtt-muted rtt-small">${__("{0} lines · {1}", [this.state.activity.length, this.money(total)])}</div>
				${
					this.state.activity
						.map(
							(a, i) => `<div class="rtt-act"><div>${esc(a.label)}</div><div class="rtt-muted rtt-small">${a.at.toLocaleTimeString()} · ${this.money(a.amount)}
						<a class="rtt-undo-link" data-i="${i}">${__("Undo")}</a></div></div>`
						)
						.join("") || `<div class="rtt-muted rtt-pad">${__("Nothing yet")}</div>`
				}`);
			$d.find(".rtt-close").on("click", () => $d.addClass("hidden"));
			$d.find(".rtt-undo-link").on("click", (e) => {
				const a = this.state.activity[Number($(e.currentTarget).attr("data-i"))];
				if (a) this.undo(a.txn, a.created).catch(noop);
			});
		}

		toast(message, on_undo) {
			const $t = $(`<div class="rtt-toast" role="status">${ICON.ok}<span>${esc(message)}</span>${on_undo ? `<a>${__("Undo")}</a>` : ""}</div>`).appendTo(this.$root.find(".rtt-toasts"));
			$t.find("a").on("click", () => {
				$t.remove();
				on_undo();
			});
			setTimeout(() => $t.fadeOut(300, () => $t.remove()), 8000);
		}

		on_key(e) {
			if (!this.ready || !this.$root.is(":visible")) return;
			if (e.key === "Alt") {
				this.$root.addClass("rtt-alt");
				return;
			}
			if (e.key === "Escape") {
				this.close_pops(true);
				return;
			}
			if ($(".modal.show, .mk-modal").length) return;
			const mod = e.ctrlKey || e.metaKey;
			// Ctrl+P on the statement tab prints the statement itself, not the whole page
			if (mod && !e.altKey && !e.shiftKey && (e.key === "p" || e.key === "P") && this.state.tab === "statement" && this.statement) {
				e.preventDefault();
				this.print_statement();
				return;
			}
			// Alt + P / J / T / L: create entries (Ctrl and plain keys are left to the browser)
			if (e.altKey && !mod && !e.shiftKey) {
				const kind = CODE_KIND[e.code];
				if (kind && this.state.tab === "match" && this.state.selected && !this.state.selected.is_reconciled) {
					e.preventDefault();
					e.stopPropagation();
					this.$root.removeClass("rtt-alt");
					this.open_entry(kind);
				}
				return;
			}
			if (mod || e.altKey) return;
			if (this.state.tab !== "match") return;
			if ($(e.target).is("input, textarea, select, button, a, [contenteditable]")) return;
			const list = this.state.txns;
			const idx = this.state.selected ? list.findIndex((t) => t.name === this.state.selected.name) : -1;
			if (e.key === "ArrowDown") {
				e.preventDefault();
				if (list[idx + 1]) this.select_txn(list[idx + 1].name);
			} else if (e.key === "ArrowUp") {
				e.preventDefault();
				if (idx > 0) this.select_txn(list[idx - 1].name);
			} else if (e.key === "Enter" && this.state.selected && !this.state.selected.is_reconciled && this.state.ptab === "match") {
				const c = this.state.candidates[0];
				if (!c || c.is_invoice || this.cand_tag(c, true).cls !== "good") return;
				e.preventDefault();
				this.do_reconcile(this.state.selected.name, [{ doctype: c.doctype, name: c.name }]).catch(noop);
			} else if (e.key === "/") {
				e.preventDefault();
				this.$body.find(".rtt-search").trigger("focus");
			}
		}
	}

	recon_tool_test.Workspace = Workspace;
})();
