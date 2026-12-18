import json
import re

import frappe
from frappe import _
from frappe.utils import add_days, cint, flt


PAYMENT_DOCTYPES = (
	"Payment Entry",
	"Journal Entry",
	"Sales Invoice",
	"Purchase Invoice",
	"Expense Claim",
	"Loan",
)
PARTY_DOCTYPES = ("Customer", "Supplier", "Employee")
JOURNAL_PARTY_DOCTYPES = PARTY_DOCTYPES + ("Shareholder",)
INTERNAL_TRANSFER_KEYWORDS = (
	"SELF",
	"OWN",
	"IMPS TO OWN",
	"SWEEP",
	"TRANSFER BETWEEN ACCOUNTS",
	"BETWEEN ACCOUNTS",
)
CONTRA_KEYWORDS = ("CASH DEPOSIT", "CASH WITHDRAWAL", "ATM", "CASH")


def _as_json(value, default=None):
	if value in (None, ""):
		return default
	if isinstance(value, str):
		return json.loads(value)
	return value


def _check_perm(doctype, ptype="read"):
	if not frappe.has_permission(doctype, ptype=ptype):
		frappe.throw(_("Not permitted to {0} {1}").format(ptype, doctype), frappe.PermissionError)


def _bank_account_context(bank_account):
	_check_perm("Bank Account", "read")
	row = frappe.db.get_value(
		"Bank Account",
		bank_account,
		["name", "account", "company", "account_name"],
		as_dict=True,
	)
	if not row:
		frappe.throw(_("Bank Account {0} not found").format(bank_account))
	if not row.account:
		frappe.throw(_("Bank Account {0} is not linked to a GL Account").format(bank_account))
	return row


def _transaction_amount(transaction):
	return abs(flt(transaction.get("deposit")) - flt(transaction.get("withdrawal")))


def _transaction_direction(transaction):
	return "Receive" if flt(transaction.get("deposit")) > 0 else "Pay"


def _gl_balance(account, to_date=None, before_date=None):
	_check_perm("GL Entry", "read")
	values = {"account": account}
	where = ["account = %(account)s", "is_cancelled = 0"]
	if before_date:
		values["before_date"] = before_date
		where.append("posting_date < %(before_date)s")
	elif to_date:
		values["to_date"] = to_date
		where.append("posting_date <= %(to_date)s")
	row = frappe.db.sql(
		f"""
		SELECT COALESCE(SUM(debit - credit), 0) AS balance
		FROM `tabGL Entry`
		WHERE {' AND '.join(where)}
		""",
		values,
		as_dict=True,
	)[0]
	return flt(row.balance)


def _extract_refs(text):
	patterns = (
		r"\b(?:UTR|NEFT|IMPS|RTGS|UPI|CHQ|CHEQUE|REF|RRN)[:\-/\s]*([A-Z0-9]{6,})\b",
		r"\b(?:INV|BILL|SI|PI)[:\-/\s]*([A-Z0-9\-/]{4,})\b",
		r"\b([A-Z]{2,}\d{4,}[A-Z0-9\-/]*)\b",
		r"\b(\d{8,})\b",
	)
	refs = set()
	for pattern in patterns:
		for match in re.findall(pattern, text or "", flags=re.I):
			refs.add(match.upper().strip())
	return refs


def _get_transaction_doc(name):
	_check_perm("Bank Transaction", "read")
	doc = frappe.get_doc("Bank Transaction", name)
	if doc.docstatus != 1:
		frappe.throw(_("Only submitted Bank Transactions can be reconciled"))
	# a stale unallocated amount from some imports: recompute with ERPNext's own formula (in memory)
	doc.update_allocated_amount()
	return doc


def _validate_company_account(account, company, label=None):
	_check_perm("Account", "read")
	row = frappe.db.get_value(
		"Account",
		account,
		["name", "company", "is_group", "account_type", "root_type"],
		as_dict=True,
	)
	if not row:
		frappe.throw(_("{0} {1} not found").format(label or _("Account"), account))
	if row.company != company:
		frappe.throw(_("{0} must belong to company {1}").format(label or _("Account"), company))
	if cint(row.is_group):
		frappe.throw(_("{0} must be a ledger account").format(label or _("Account")))
	return row


def _set_company_gstin_if_available(doc):
	if not doc.meta.has_field("company_gstin") or doc.company_gstin:
		return

	try:
		from india_compliance.gst_india.utils import get_gstin_list
	except ImportError:
		return

	default_gstin = frappe.db.get_value("Company", doc.company, "gstin")
	if default_gstin:
		doc.company_gstin = default_gstin
		return

	gstins = get_gstin_list(doc.company)
	if len(gstins) == 1:
		doc.company_gstin = gstins[0]


def _pl_cost_center(account, company):
	"""Profit and Loss rows (bank charges, interest) need a cost center: the company default."""
	if frappe.get_cached_value("Account", account, "report_type") != "Profit and Loss":
		return None
	import erpnext

	return erpnext.get_default_cost_center(company)


def _insert_and_submit_journal_entry(doc):
	_set_company_gstin_if_available(doc)
	doc.insert()
	doc.submit()


def _text_for_detection(transaction):
	return " ".join(
		filter(
			None,
			[
				transaction.get("description"),
				transaction.get("reference_number"),
				transaction.get("transaction_id"),
				transaction.get("transaction_type"),
				transaction.get("bank_party_name"),
			],
		)
	).upper()


def _own_account_numbers(bank_account=None):
	"""Account numbers of the company's other bank accounts (cached for the request)."""
	cache = getattr(frappe.local, "rtt_own_account_numbers", None)
	if cache is None:
		cache = frappe.local.rtt_own_account_numbers = {}
	if bank_account not in cache:
		rows = frappe.get_all(
			"Bank Account",
			filters={"is_company_account": 1, "name": ["!=", bank_account or ""]},
			fields=["bank_account_no", "iban"],
		)
		numbers = set()
		for r in rows:
			for v in (r.bank_account_no, r.iban):
				digits = re.sub(r"\s", "", v or "").upper()
				if len(digits) >= 6:
					numbers.add(digits)
		cache[bank_account] = numbers
	return cache[bank_account]


def _detect_actions(transaction):
	text = _text_for_detection(transaction)
	actions = []
	# "TRANSFER" alone is on every NEFT/IMPS line (ICICI: "TO TRANSFER-INB NEFT ... --Supplier"), so it is
	# an own-account transfer only with SELF / OWN / SWEEP, or another own bank account's number in the text
	internal_hits = [word for word in INTERNAL_TRANSFER_KEYWORDS if re.search(rf"\b{re.escape(word)}\b", text)]
	own_numbers = [n for n in _own_account_numbers(transaction.get("bank_account")) if n in text]
	if own_numbers:
		internal_hits.append(_("own account {0}").format("…" + own_numbers[0][-4:]))
	contra_hits = [word for word in CONTRA_KEYWORDS if word in text]

	if internal_hits:
		score = 92 if any(word in text for word in ("SELF", "OWN", "BETWEEN ACCOUNTS")) else 82
		actions.append(
			{
				"action": "Internal Transfer",
				"score": score,
				"label": _("Suggested: Internal Transfer"),
				"reason": _("Narration contains {0}").format(", ".join(internal_hits[:3])),
			}
		)

	if contra_hits:
		score = 90 if any(word in text for word in ("CASH DEPOSIT", "CASH WITHDRAWAL", "ATM")) else 76
		actions.append(
			{
				"action": "Contra Entry",
				"score": score,
				"label": _("Suggested: Contra Entry"),
				"reason": _("Narration contains {0}").format(", ".join(contra_hits[:3])),
			}
		)

	if not actions:
		direction = _transaction_direction(transaction)
		actions.append(
			{
				"action": "Customer Receipt" if direction == "Receive" else "Supplier Payment",
				"score": 45,
				"label": _("Suggested: {0}").format(_("Customer Receipt") if direction == "Receive" else _("Supplier Payment")),
				"reason": _("Based on money direction"),
			}
		)

	actions.sort(key=lambda row: row["score"], reverse=True)
	return actions


def _set_party_from_vouchers(transaction):
	"""Fill the bank line's Payment From / To (Customer, Supplier, Employee, Shareholder ...) from the
	first linked voucher that has a party, when the line has none yet. Both fields are allowed on submit."""
	if transaction.party_type and transaction.party:
		return
	for row in transaction.get("payment_entries") or []:
		party_type = party = None
		if row.payment_document == "Payment Entry":
			party_type, party = frappe.db.get_value("Payment Entry", row.payment_entry, ["party_type", "party"]) or (None, None)
		elif row.payment_document == "Journal Entry":
			hit = frappe.db.get_value(
				"Journal Entry Account",
				{"parent": row.payment_entry, "parenttype": "Journal Entry", "party": ["is", "set"]},
				["party_type", "party"],
				order_by="idx asc",
			)
			party_type, party = hit or (None, None)
		elif row.payment_document in ("Sales Invoice", "Purchase Invoice"):
			field = "customer" if row.payment_document == "Sales Invoice" else "supplier"
			party = frappe.db.get_value(row.payment_document, row.payment_entry, field)
			party_type = "Customer" if field == "customer" else "Supplier"
		if party_type and party:
			transaction.party_type, transaction.party = party_type, party
			return


@frappe.whitelist()
def reconcile_transaction(bank_transaction, vouchers):
	_check_perm("Bank Transaction", "write")
	vouchers = _as_json(vouchers, []) or []
	if not vouchers:
		frappe.throw(_("Select at least one voucher"))
	transaction = _get_transaction_doc(bank_transaction)
	existing = {(row.payment_document, row.payment_entry) for row in transaction.get("payment_entries")}
	payload = []
	for voucher in vouchers:
		doctype = voucher.get("doctype") or voucher.get("payment_doctype")
		name = voucher.get("name") or voucher.get("payment_name")
		if doctype not in PAYMENT_DOCTYPES:
			frappe.throw(_("Unsupported voucher type {0}").format(doctype))
		_check_perm(doctype, "read")
		if not frappe.db.exists(doctype, name):
			frappe.throw(_("{0} {1} not found").format(doctype, name))
		if (doctype, name) not in existing:
			payload.append({"payment_doctype": doctype, "payment_name": name})
	if not payload:
		return {"status": "ok", "message": _("Already reconciled"), "transaction": transaction.name}

	transaction.add_payment_entries(payload)
	transaction.validate_duplicate_references()
	transaction.allocate_payment_entries()
	transaction.update_allocated_amount()
	transaction.set_status()
	_set_party_from_vouchers(transaction)
	transaction.save()
	frappe.db.commit()
	return {
		"status": "ok",
		"transaction": transaction.name,
		"allocated_amount": transaction.allocated_amount,
		"unallocated_amount": transaction.unallocated_amount,
		"is_reconciled": flt(transaction.unallocated_amount) <= 0,
	}


@frappe.whitelist()
def create_voucher(
	voucher_type,
	bank_account,
	amount,
	date,
	entry_type=None,
	party_type=None,
	party=None,
	mode=None,
	narration=None,
	reference_number=None,
	counterparty_account=None,
	journal_template=None,
	journal_accounts=None,
	principal_amount=None,
	interest_amount=None,
	bank_transaction=None,
	reference_date=None,
):
	amount = flt(amount)
	if amount <= 0:
		frappe.throw(_("Amount must be greater than zero"))
	if voucher_type not in PAYMENT_DOCTYPES:
		frappe.throw(_("Unsupported voucher type {0}").format(voucher_type))
	ctx = _bank_account_context(bank_account)
	transaction = frappe.get_doc("Bank Transaction", bank_transaction) if bank_transaction else None
	bank_direction = _transaction_direction(transaction.as_dict()) if transaction else "Pay"
	direction = entry_type if entry_type in ("Receive", "Pay") else bank_direction

	if voucher_type == "Payment Entry":
		name = _create_payment_entry(
			ctx,
			amount,
			date,
			party_type,
			party,
			mode,
			narration,
			reference_number,
			direction,
			counterparty_account,
			bank_direction,
		)
	elif voucher_type == "Journal Entry":
		name = _create_journal_entry(
			ctx,
			amount,
			date,
			counterparty_account,
			narration,
			reference_number,
			direction,
			entry_type,
			journal_template,
			journal_accounts,
		)
	elif voucher_type == "Loan":
		name = _create_loan_journal_entry(
			ctx,
			amount,
			date,
			journal_template,
			narration,
			reference_number,
			bank_direction,
			principal_amount,
			interest_amount,
			reference_date,
		)
	elif voucher_type in ("Sales Invoice", "Purchase Invoice"):
		name = _create_invoice(voucher_type, ctx, amount, date, party, narration)
	else:
		frappe.throw(_("Create Expense Claim requires expense line details. Use Journal Entry for expense creation from this panel."))

	reconcile_doctype = "Journal Entry" if voucher_type == "Loan" else voucher_type
	result = {"status": "ok", "doctype": reconcile_doctype, "name": name}
	if bank_transaction and name:
		result["reconciliation"] = reconcile_transaction(bank_transaction, [{"doctype": reconcile_doctype, "name": name}])
	return result


@frappe.whitelist()
def create_internal_transfer(
	bank_transaction,
	from_bank_account,
	to_bank_account,
	amount,
	date,
	reference_number=None,
	mode=None,
	remarks=None,
	reference_date=None,
	custom_remarks=0,
):
	_check_perm("Payment Entry", "create")
	transaction = _get_transaction_doc(bank_transaction)
	amount = flt(amount)
	if amount <= 0:
		frappe.throw(_("Amount must be greater than zero"))
	if from_bank_account == to_bank_account:
		frappe.throw(_("From Bank Account and To Bank Account cannot be the same"))

	from_ctx = _bank_account_context(from_bank_account)
	to_ctx = _bank_account_context(to_bank_account)
	if from_ctx.company != to_ctx.company:
		frappe.throw(_("Both bank accounts must belong to the same company"))
	if transaction.bank_account not in (from_bank_account, to_bank_account):
		frappe.throw(_("Selected Bank Transaction must belong to either the source or target bank account"))

	if flt(transaction.withdrawal) > 0 and transaction.bank_account != from_bank_account:
		frappe.throw(_("For a withdrawal transaction, From Bank Account must be the selected bank account"))
	if flt(transaction.deposit) > 0 and transaction.bank_account != to_bank_account:
		frappe.throw(_("For a deposit transaction, To Bank Account must be the selected bank account"))

	duplicate = _find_duplicate_internal_transfer(
		from_ctx.account,
		to_ctx.account,
		from_ctx.company,
		amount,
		date,
		reference_number,
	)
	if duplicate:
		frappe.throw(_("Possible duplicate Internal Transfer already exists: {0}").format(duplicate))

	doc = frappe.new_doc("Payment Entry")
	doc.company = from_ctx.company
	doc.posting_date = date
	doc.payment_type = "Internal Transfer"
	doc.paid_from = from_ctx.account
	doc.paid_to = to_ctx.account
	doc.paid_amount = amount
	doc.received_amount = amount
	doc.reference_no = reference_number or "BANK-TRANSFER"
	doc.reference_date = reference_date or date
	doc.mode_of_payment = mode
	doc.remarks = remarks
	if cint(custom_remarks) and remarks:
		doc.custom_remarks = 1
	doc.insert()
	doc.submit()

	result = reconcile_transaction(bank_transaction, [{"doctype": "Payment Entry", "name": doc.name}])
	return {
		"status": "ok",
		"doctype": "Payment Entry",
		"name": doc.name,
		"reconciliation": result,
	}


def _find_duplicate_internal_transfer(from_account, to_account, company, amount, date, reference_number=None):
	values = {
		"company": company,
		"from_account": from_account,
		"to_account": to_account,
		"amount": amount,
		"from_date": add_days(date, -3),
		"to_date": add_days(date, 3),
	}
	ref_sql = ""
	if reference_number:
		values["reference_number"] = reference_number
		ref_sql = "AND pe.reference_no = %(reference_number)s"
	rows = frappe.db.sql(
		f"""
		SELECT pe.name
		FROM `tabPayment Entry` pe
		WHERE pe.docstatus = 1
			AND pe.company = %(company)s
			AND pe.payment_type = 'Internal Transfer'
			AND pe.paid_from = %(from_account)s
			AND pe.paid_to = %(to_account)s
			AND pe.posting_date BETWEEN %(from_date)s AND %(to_date)s
			AND pe.paid_amount = %(amount)s
			{ref_sql}
		LIMIT 1
		""",
		values,
		as_dict=True,
	)
	return rows[0].name if rows else None


def _find_internal_transfer_pair(ctx, transaction):
	amount = _transaction_amount(transaction)
	opposite_amount_field = "deposit" if flt(transaction.withdrawal) > 0 else "withdrawal"
	rows = frappe.db.sql(
		f"""
		SELECT bt.name, bt.bank_account, bt.date, bt.deposit, bt.withdrawal, bt.description,
			bt.reference_number, bt.transaction_id
		FROM `tabBank Transaction` bt
		INNER JOIN `tabBank Account` ba ON ba.name = bt.bank_account
		WHERE bt.docstatus = 1
			AND (ABS(IFNULL(bt.withdrawal, 0) - IFNULL(bt.deposit, 0)) - (SELECT COALESCE(SUM(btp_.allocated_amount), 0) FROM `tabBank Transaction Payments` btp_ WHERE btp_.parent = bt.name AND btp_.parenttype = 'Bank Transaction')) > 0.005
			AND bt.bank_account != %(bank_account)s
			AND ba.company = %(company)s
			AND bt.date BETWEEN %(from_date)s AND %(to_date)s
			AND bt.{opposite_amount_field} = %(amount)s
		ORDER BY ABS(DATEDIFF(bt.date, %(date)s)) ASC, bt.creation ASC
		LIMIT 2
		""",
		{
			"bank_account": transaction.bank_account,
			"company": ctx.company,
			"from_date": add_days(transaction.date, -3),
			"to_date": add_days(transaction.date, 3),
			"date": transaction.date,
			"amount": amount,
		},
		as_dict=True,
	)
	return rows[0] if len(rows) == 1 else None


def _create_payment_entry(
	ctx,
	amount,
	date,
	party_type,
	party,
	mode,
	narration,
	reference_number,
	direction,
	counterparty_account=None,
	bank_direction="Pay",
):
	_check_perm("Payment Entry", "create")
	if direction == "Internal Transfer":
		if not counterparty_account:
			frappe.throw(_("Counterparty Account is required for Internal Transfer"))
		_validate_company_account(counterparty_account, ctx.company, _("Counterparty Account"))
		doc = frappe.new_doc("Payment Entry")
		doc.company = ctx.company
		doc.posting_date = date
		doc.payment_type = "Internal Transfer"
		doc.mode_of_payment = mode
		doc.reference_no = reference_number or "BANK-TRANSFER"
		doc.reference_date = date
		doc.remarks = narration
		doc.paid_amount = amount
		doc.received_amount = amount
		if bank_direction == "Receive":
			doc.paid_from = counterparty_account
			doc.paid_to = ctx.account
		else:
			doc.paid_from = ctx.account
			doc.paid_to = counterparty_account
		doc.insert()
		doc.submit()
		return doc.name

	if party_type not in PARTY_DOCTYPES or not party:
		frappe.throw(_("Party Type and Party are required for Payment Entry"))
	from erpnext.accounts.party import get_party_account

	party_account = get_party_account(party_type, party, ctx.company)
	doc = frappe.new_doc("Payment Entry")
	doc.company = ctx.company
	doc.posting_date = date
	doc.payment_type = direction
	doc.party_type = party_type
	doc.party = party
	doc.mode_of_payment = mode
	doc.reference_no = reference_number or "BANK-RECON"
	doc.reference_date = date
	doc.remarks = narration
	doc.bank_account = ctx.name
	doc.paid_amount = amount
	doc.received_amount = amount
	if direction == "Receive":
		doc.paid_from = party_account
		doc.paid_to = ctx.account
	else:
		doc.paid_from = ctx.account
		doc.paid_to = party_account
	doc.insert()
	doc.submit()
	return doc.name


def _create_journal_entry(
	ctx,
	amount,
	date,
	counterparty_account,
	narration,
	reference_number,
	direction,
	entry_type=None,
	journal_template=None,
	journal_accounts=None,
):
	_check_perm("Journal Entry", "create")
	journal_accounts = _as_json(journal_accounts, []) or []
	if journal_accounts:
		return _create_journal_entry_from_rows(
			ctx,
			date,
			entry_type,
			journal_template,
			journal_accounts,
			narration,
			reference_number,
		)

	if not counterparty_account:
		frappe.throw(_("Counterparty Account is required for Journal Entry"))
	if not frappe.db.exists("Account", {"name": counterparty_account, "company": ctx.company, "is_group": 0}):
		frappe.throw(_("Select a ledger Account for the same company"))
	doc = frappe.new_doc("Journal Entry")
	doc.company = ctx.company
	doc.voucher_type = entry_type or "Journal Entry"
	doc.posting_date = date
	doc.cheque_no = reference_number
	doc.cheque_date = date
	doc.user_remark = narration
	if journal_template:
		_apply_journal_template_header(doc, journal_template, ctx.company)
	bank_is_debit = direction == "Receive"
	doc.append("accounts", {
		"account": ctx.account,
		"debit_in_account_currency": amount if bank_is_debit else 0,
		"credit_in_account_currency": 0 if bank_is_debit else amount,
	})
	doc.append("accounts", {
		"account": counterparty_account,
		"debit_in_account_currency": 0 if bank_is_debit else amount,
		"credit_in_account_currency": amount if bank_is_debit else 0,
	})
	_insert_and_submit_journal_entry(doc)
	return doc.name


def _create_journal_entry_from_rows(
	ctx,
	date,
	entry_type,
	journal_template,
	journal_accounts,
	narration,
	reference_number,
):
	rows = _clean_journal_account_rows(journal_accounts, ctx.company)
	if len(rows) < 2:
		frappe.throw(_("Add at least two accounting rows"))

	debit_total = sum(flt(row["debit_in_account_currency"]) for row in rows)
	credit_total = sum(flt(row["credit_in_account_currency"]) for row in rows)
	if flt(debit_total, 2) <= 0 or flt(debit_total, 2) != flt(credit_total, 2):
		frappe.throw(_("Debit and Credit totals must match"))

	if not any(row["account"] == ctx.account for row in rows):
		frappe.throw(_("One accounting row must use the selected bank account GL {0}").format(ctx.account))

	doc = frappe.new_doc("Journal Entry")
	doc.company = ctx.company
	doc.voucher_type = entry_type or "Journal Entry"
	doc.posting_date = date
	doc.cheque_no = reference_number
	doc.cheque_date = date
	doc.user_remark = narration
	if entry_type == "Opening Entry":
		doc.is_opening = "Yes"
	if journal_template:
		_apply_journal_template_header(doc, journal_template, ctx.company)
		doc.voucher_type = entry_type or doc.voucher_type

	for row in rows:
		doc.append("accounts", row)

	_insert_and_submit_journal_entry(doc)
	return doc.name


def _clean_journal_account_rows(rows, company):
	cleaned = []
	for row in rows:
		account = row.get("account")
		debit = flt(row.get("debit") or row.get("debit_in_account_currency"))
		credit = flt(row.get("credit") or row.get("credit_in_account_currency"))
		if not account and not debit and not credit:
			continue
		if not account:
			frappe.throw(_("Account is required in every accounting row"))
		if debit and credit:
			frappe.throw(_("A Journal Entry row cannot have both Debit and Credit"))
		if debit < 0 or credit < 0:
			frappe.throw(_("Debit and Credit cannot be negative"))

		_validate_company_account(account, company, _("Account"))
		party_type = row.get("party_type")
		party = row.get("party")
		if party and party_type:
			if party_type not in JOURNAL_PARTY_DOCTYPES:
				frappe.throw(_("Unsupported Party Type {0}").format(party_type))
			_check_perm(party_type, "read")
			if not frappe.db.exists(party_type, party):
				frappe.throw(_("{0} {1} not found").format(party_type, party))
		else:
			party_type = None
			party = None
		cleaned.append(
			{
				"account": account,
				"party_type": party_type,
				"party": party,
				"debit_in_account_currency": debit,
				"credit_in_account_currency": credit,
			}
		)
	return cleaned


def _apply_journal_template_header(doc, journal_template, company):
	_check_perm("Journal Entry Template", "read")
	template = frappe.get_doc("Journal Entry Template", journal_template)
	if template.company and template.company != company:
		frappe.throw(_("Template company must match the selected Bank Account company"))
	doc.from_template = journal_template
	doc.voucher_type = template.voucher_type or doc.voucher_type
	doc.naming_series = template.naming_series
	doc.is_opening = template.is_opening
	doc.multi_currency = template.multi_currency


def _create_loan_journal_entry(
	ctx,
	amount,
	date,
	journal_template,
	narration,
	reference_number,
	bank_direction,
	principal_amount=None,
	interest_amount=None,
	reference_date=None,
):
	_check_perm("Journal Entry", "create")
	_check_perm("Journal Entry Template", "read")
	if not journal_template:
		frappe.throw(_("From Template is required for Loan"))

	template = frappe.get_doc("Journal Entry Template", journal_template)
	if template.company != ctx.company:
		frappe.throw(_("Template company must match the selected Bank Account company"))

	template_accounts = [row.account for row in template.accounts if row.account]
	if not template_accounts:
		frappe.throw(_("Selected template has no accounts"))

	for account in template_accounts:
		_validate_company_account(account, ctx.company, _("Template Account"))

	bank_account = ctx.account
	if bank_account not in template_accounts:
		frappe.throw(_("Selected template must include the Bank Account GL {0}").format(bank_account))

	non_bank_accounts = [account for account in template_accounts if account != bank_account]
	if not non_bank_accounts:
		frappe.throw(_("Selected template must include at least one loan account"))

	interest = flt(interest_amount)
	principal = flt(principal_amount)
	if interest and not principal:
		principal = amount - interest
	elif principal and not interest:
		interest = amount - principal
	elif not principal and not interest:
		principal = amount

	if principal < 0 or interest < 0:
		frappe.throw(_("Principal and Interest cannot be negative"))
	if flt(principal + interest, 2) != flt(amount, 2):
		frappe.throw(_("Principal and Interest must total Amount"))

	interest_account = next((account for account in non_bank_accounts if "interest" in account.lower()), None)
	principal_accounts = [account for account in non_bank_accounts if account != interest_account]
	principal_account = principal_accounts[0] if principal_accounts else interest_account
	if not principal_account:
		frappe.throw(_("Selected template must include a principal account"))

	allocations = {bank_account: amount, principal_account: principal}
	if interest_account and interest:
		allocations[interest_account] = interest
	elif interest:
		frappe.throw(_("Template needs an Interest account to post Interest amount"))

	doc = frappe.new_doc("Journal Entry")
	doc.company = ctx.company
	doc.from_template = journal_template
	doc.voucher_type = template.voucher_type or "Journal Entry"
	doc.naming_series = template.naming_series
	doc.is_opening = template.is_opening
	doc.multi_currency = template.multi_currency
	doc.posting_date = date
	doc.cheque_no = reference_number
	doc.cheque_date = reference_date or date
	doc.user_remark = narration
	bank_is_debit = bank_direction == "Receive"

	for account in template_accounts:
		row_amount = flt(allocations.get(account))
		if not row_amount:
			continue
		is_bank_row = account == bank_account
		is_debit = bank_is_debit if is_bank_row else not bank_is_debit
		doc.append(
			"accounts",
			{
				"account": account,
				"debit_in_account_currency": row_amount if is_debit else 0,
				"credit_in_account_currency": 0 if is_debit else row_amount,
				"cost_center": _pl_cost_center(account, ctx.company),
			},
		)

	_insert_and_submit_journal_entry(doc)
	return doc.name


def _create_invoice(voucher_type, ctx, amount, date, party, narration):
	_check_perm(voucher_type, "create")
	if not party:
		frappe.throw(_("Party is required for {0}").format(voucher_type))
	item = frappe.db.get_value("Item", {"is_stock_item": 0, "disabled": 0}, "name")
	if not item:
		frappe.throw(_("Create a non-stock Item before creating invoices from reconciliation"))
	doc = frappe.new_doc(voucher_type)
	doc.company = ctx.company
	doc.posting_date = date
	doc.due_date = date
	doc.remarks = narration
	if voucher_type == "Sales Invoice":
		doc.customer = party
	else:
		doc.supplier = party
	doc.append("items", {"item_code": item, "qty": 1, "rate": amount})
	doc.insert()
	doc.submit()
	return doc.name


