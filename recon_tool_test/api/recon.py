"""Workspace API for the redesigned Bank Reconciliation page (recon_tool_test).

Builds on the matching/voucher engine in ``recon_tool_test.api.bank_recon`` and
adds what the new screen needs: account cards, balance summary, open Payment /
Journal Entries oldest first with Best Match suggestions, one-click reconcile
with duplicate checks, undo, reconciliation statement and clearance checks.
Nothing is reconciled automatically: every match is the user's click.
"""

import json
import re
from datetime import timedelta

# used only by the bank statement import (commented out at the end of this file)
# import csv
# import io
# from collections import Counter
# from datetime import date, datetime

import frappe
from frappe import _
from frappe.utils import add_days, cint, cstr, flt, getdate, now_datetime

from recon_tool_test.api import bank_recon as core

STATEMENT_BALANCE_KEY = "rtt_statement_balances::{0}"
VOUCHER_DOCTYPES = ("Payment Entry", "Journal Entry")
INVOICE_DOCTYPES = ("Sales Invoice", "Purchase Invoice")
NARRATION_STOPWORDS = {
	"NEFT", "IMPS", "RTGS", "UPI", "INB", "UTR", "NO", "TO", "BY", "FROM", "TRANSFER", "TRF", "CHQ",
	"CHEQUE", "REF", "DEP", "WDL", "ATM", "CASH", "BANK", "THE", "AND", "FOR", "PVT", "PRIVATE", "LTD",
	"LIMITED", "LLP", "PAYMENT", "PAY", "RECEIVED", "CREDIT", "DEBIT", "ACH", "NACH", "ECS", "INTEREST",
	"CHARGES", "CHGS", "GST", "BULK", "POSTING", "SALARY", "SELF", "OWN", "FUND", "SBI", "HDFC", "ICICI",
	"AXIS", "KOTAK", "PNB", "BOB", "YES", "IDFC", "OKAXIS", "OKSBI", "OKHDFCBANK", "OKICICI", "YBL", "PAYTM",
}


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def _txn_summary(row):
	row = frappe._dict(row)
	return {
		"name": row.name,
		"date": str(row.date) if row.date else None,
		"description": row.description,
		"reference_number": row.reference_number or row.transaction_id,
		"deposit": flt(row.deposit),
		"withdrawal": flt(row.withdrawal),
		"amount": core._transaction_amount(row),
		"unallocated_amount": flt(row.unallocated_amount),
		"direction": core._transaction_direction(row),
	}


def _get_txn(name, ptype="read"):
	doc = frappe.get_doc("Bank Transaction", name)
	doc.check_permission(ptype)
	# some imports leave a stale unallocated amount (0 on an open line): use ERPNext's own formula,
	# which save() applies again anyway, so the line can be matched
	if doc.docstatus == 1:
		doc.update_allocated_amount()
	return doc


def _currency_of(account):
	return frappe.get_cached_value("Account", account, "account_currency") if account else None


def _linked_bank_transactions(vouchers):
	"""Map (payment_document, payment_entry) -> bank transaction name for given vouchers."""
	if not vouchers:
		return {}
	names = list({v[1] for v in vouchers})
	rows = frappe.db.sql(
		"""
		SELECT btp.payment_document, btp.payment_entry, btp.parent, bt.date
		FROM `tabBank Transaction Payments` btp
		INNER JOIN `tabBank Transaction` bt ON bt.name = btp.parent
		WHERE btp.payment_entry IN %(names)s AND bt.docstatus = 1
		""",
		{"names": names},
		as_dict=True,
	)
	return {(r.payment_document, r.payment_entry): r for r in rows}


# ---------------------------------------------------------------------------
# init, accounts, balances
# ---------------------------------------------------------------------------


@frappe.whitelist()
def get_init_data(company=None):
	core._check_perm("Bank Account")
	companies = frappe.get_list("Company", pluck="name", order_by="name asc")
	company = company if company in companies else None
	company = company or frappe.defaults.get_user_default("Company")
	if company not in companies:
		company = companies[0] if companies else None

	accounts = frappe.get_list(
		"Bank Account",
		filters={"is_company_account": 1, "disabled": 0},
		fields=[
			"name", "account_name", "bank", "account_type", "account_subtype", "account",
			"company", "bank_account_no", "is_default", "last_integration_date",
		],
		order_by="is_default desc, account_name asc",
	)
	open_counts = {}
	if accounts:
		open_counts = dict(
			frappe.db.sql(
				"""
				SELECT bank_account, COUNT(*) FROM `tabBank Transaction`
				WHERE docstatus = 1 AND (ABS(IFNULL(withdrawal, 0) - IFNULL(deposit, 0)) - (SELECT COALESCE(SUM(btp_.allocated_amount), 0) FROM `tabBank Transaction Payments` btp_ WHERE btp_.parent = `tabBank Transaction`.name AND btp_.parenttype = 'Bank Transaction')) > 0.005 AND bank_account IN %(names)s
				GROUP BY bank_account
				""",
				{"names": [a.name for a in accounts]},
			)
		)
	for row in accounts:
		row.currency = _currency_of(row.account)
		row.mask = (row.bank_account_no or "")[-4:]
		row.open_count = cint(open_counts.get(row.name))

	fiscal_years = []
	if company:
		try:
			from erpnext.accounts.utils import get_fiscal_year

			today = getdate()
			current = get_fiscal_year(today, company=company, as_dict=True)
			fiscal_years.append({"name": current.name, "from": str(current.year_start_date), "to": str(current.year_end_date)})
			previous = get_fiscal_year(add_days(current.year_start_date, -1), company=company, as_dict=True)
			fiscal_years.append({"name": previous.name, "from": str(previous.year_start_date), "to": str(previous.year_end_date)})
		except Exception:
			pass

	return {
		"companies": companies,
		"company": company,
		"accounts": accounts,
		"fiscal_years": fiscal_years,
		"modes": _modes_of_payment(),
		"templates": _journal_templates(company),
		"cost_center": _default_cost_center(company),
	}


def _default_cost_center(company):
	if not company:
		return None
	import erpnext

	return erpnext.get_default_cost_center(company)


def _ref_no(txn, reference_no=None):
	"""Reference for the voucher: what the user typed, else the bank's reference or narration."""
	return cstr(reference_no or txn.reference_number or txn.transaction_id or cstr(txn.description)[:100] or txn.name).strip()[:140]


@frappe.whitelist()
def get_party_account(party_type, party, company):
	"""Receivable / payable account of the party (Paid From / Paid To in Record Payment)."""
	if party_type not in core.PARTY_DOCTYPES or not party or not company:
		return None
	core._check_perm(party_type)
	from erpnext.accounts.party import get_party_account as party_account

	return party_account(party_type, party, company)


def _modes_of_payment():
	"""Enabled modes of payment, most used first (so the usual one is the default)."""
	try:
		modes = frappe.get_all("Mode of Payment", filters={"enabled": 1}, pluck="name", order_by="name asc")
		usage = dict(
			frappe.db.sql(
				"""
				SELECT mode_of_payment, COUNT(*) FROM `tabPayment Entry`
				WHERE docstatus = 1 AND IFNULL(mode_of_payment, '') != ''
				GROUP BY mode_of_payment
				"""
			)
		)
	except Exception:
		return []
	return sorted(modes, key=lambda m: -cint(usage.get(m)))


def _journal_templates(company):
	"""Journal Entry Templates of the company with their accounts (used for loan EMIs)."""
	if not company or not frappe.has_permission("Journal Entry Template", "read"):
		return []
	templates = frappe.get_all(
		"Journal Entry Template", filters={"company": company}, fields=["name", "voucher_type"], order_by="name asc"
	)
	for row in templates:
		row.accounts = frappe.get_all(
			"Journal Entry Template Account",
			filters={"parent": row.name, "parenttype": "Journal Entry Template"},
			pluck="account",
			order_by="idx asc",
		)
	return templates


def _statement_balances(bank_account):
	raw = frappe.defaults.get_global_default(STATEMENT_BALANCE_KEY.format(bank_account))
	try:
		return json.loads(raw) if raw else {}
	except Exception:
		return {}


def _save_statement_balances(bank_account, balances):
	frappe.defaults.set_global_default(STATEMENT_BALANCE_KEY.format(bank_account), json.dumps(balances, sort_keys=True))


def _statement_balance_on(bank_account, to_date):
	"""Bank statement closing balance on ``to_date``.

	Uses an exact stored balance when present, otherwise the latest stored
	balance before ``to_date`` rolled forward with the imported bank lines.
	"""
	balances = _statement_balances(bank_account)
	if not balances:
		return None, None
	to_date = str(getdate(to_date))
	if to_date in balances:
		return flt(balances[to_date]), "exact"
	earlier = sorted(d for d in balances if d < to_date)
	if not earlier:
		return None, None
	base_date = earlier[-1]
	movement = frappe.db.sql(
		"""
		SELECT COALESCE(SUM(deposit - withdrawal), 0)
		FROM `tabBank Transaction`
		WHERE docstatus = 1 AND bank_account = %s AND date > %s AND date <= %s
		""",
		(bank_account, base_date, to_date),
	)[0][0]
	return flt(balances[base_date]) + flt(movement), "derived"


@frappe.whitelist()
def set_statement_balance(bank_account, date, balance=None):
	core._check_perm("Bank Transaction", "write")
	core._bank_account_context(bank_account)
	balances = _statement_balances(bank_account)
	key = str(getdate(date))
	if balance in (None, ""):
		balances.pop(key, None)
	else:
		balances[key] = flt(balance)
	_save_statement_balances(bank_account, balances)
	return {"date": key, "balance": balances.get(key)}


@frappe.whitelist()
def get_account_summary(bank_account, from_date, to_date):
	ctx = core._bank_account_context(bank_account)
	opening = core._gl_balance(ctx.account, before_date=from_date)
	closing_system = core._gl_balance(ctx.account, to_date=to_date)
	statement, statement_source = _statement_balance_on(bank_account, to_date)
	counts = frappe.db.sql(
		"""
		SELECT
			COUNT(*) AS total,
			SUM(CASE WHEN (ABS(IFNULL(withdrawal, 0) - IFNULL(deposit, 0)) - (SELECT COALESCE(SUM(btp_.allocated_amount), 0) FROM `tabBank Transaction Payments` btp_ WHERE btp_.parent = `tabBank Transaction`.name AND btp_.parenttype = 'Bank Transaction')) <= 0.005 THEN 1 ELSE 0 END) AS reconciled,
			COALESCE(SUM(deposit), 0) AS total_in,
			COALESCE(SUM(withdrawal), 0) AS total_out,
			COALESCE(SUM(CASE WHEN (ABS(IFNULL(withdrawal, 0) - IFNULL(deposit, 0)) - (SELECT COALESCE(SUM(btp_.allocated_amount), 0) FROM `tabBank Transaction Payments` btp_ WHERE btp_.parent = `tabBank Transaction`.name AND btp_.parenttype = 'Bank Transaction')) > 0.005 THEN (ABS(IFNULL(withdrawal, 0) - IFNULL(deposit, 0)) - (SELECT COALESCE(SUM(btp_.allocated_amount), 0) FROM `tabBank Transaction Payments` btp_ WHERE btp_.parent = `tabBank Transaction`.name AND btp_.parenttype = 'Bank Transaction')) ELSE 0 END), 0) AS open_amount
		FROM `tabBank Transaction`
		WHERE docstatus = 1 AND bank_account = %(bank_account)s
			AND date BETWEEN %(from_date)s AND %(to_date)s
		""",
		{"bank_account": bank_account, "from_date": from_date, "to_date": to_date},
		as_dict=True,
	)[0]
	return {
		"bank_account": ctx.name,
		"account_name": ctx.account_name,
		"gl_account": ctx.account,
		"currency": _currency_of(ctx.account),
		"opening_balance": opening,
		"closing_system": closing_system,
		"closing_statement": statement,
		"statement_source": statement_source,
		"difference": (flt(statement) - closing_system) if statement is not None else None,
		"total": cint(counts.total),
		"reconciled": cint(counts.reconciled),
		"total_in": flt(counts.total_in),
		"total_out": flt(counts.total_out),
		"open_amount": flt(counts.open_amount),
	}


# ---------------------------------------------------------------------------
# transactions list
# ---------------------------------------------------------------------------


@frappe.whitelist()
def get_transactions(
	bank_account,
	from_date,
	to_date,
	status="unreconciled",
	direction="all",
	search="",
	amount=None,
	sort="asc",
	start=0,
	page_length=50,
):
	core._check_perm("Bank Transaction")
	core._bank_account_context(bank_account)
	values = {
		"bank_account": bank_account,
		"from_date": from_date,
		"to_date": to_date,
		"start": cint(start),
		"page_length": min(cint(page_length) or 50, 500),
	}
	base = ["bt.docstatus = 1", "bt.bank_account = %(bank_account)s", "bt.date BETWEEN %(from_date)s AND %(to_date)s"]
	filters = []
	if direction == "in":
		filters.append("bt.deposit > 0")
	elif direction == "out":
		filters.append("bt.withdrawal > 0")
	if search:
		values["search"] = f"%{search.strip()}%"
		filters.append(
			"""(bt.name LIKE %(search)s OR bt.description LIKE %(search)s OR bt.reference_number LIKE %(search)s
			OR bt.transaction_id LIKE %(search)s OR bt.bank_party_name LIKE %(search)s OR bt.party LIKE %(search)s)"""
		)
	if flt(amount):
		values["amount"] = abs(flt(amount))
		filters.append("(bt.deposit = %(amount)s OR bt.withdrawal = %(amount)s OR (ABS(IFNULL(bt.withdrawal, 0) - IFNULL(bt.deposit, 0)) - (SELECT COALESCE(SUM(btp_.allocated_amount), 0) FROM `tabBank Transaction Payments` btp_ WHERE btp_.parent = bt.name AND btp_.parenttype = 'Bank Transaction')) = %(amount)s)")

	common = " AND ".join(base + filters)
	counts = frappe.db.sql(
		f"""
		SELECT
			COUNT(*) AS all_count,
			SUM(CASE WHEN (ABS(IFNULL(bt.withdrawal, 0) - IFNULL(bt.deposit, 0)) - (SELECT COALESCE(SUM(btp_.allocated_amount), 0) FROM `tabBank Transaction Payments` btp_ WHERE btp_.parent = bt.name AND btp_.parenttype = 'Bank Transaction')) > 0.005 THEN 1 ELSE 0 END) AS unreconciled,
			SUM(CASE WHEN (ABS(IFNULL(bt.withdrawal, 0) - IFNULL(bt.deposit, 0)) - (SELECT COALESCE(SUM(btp_.allocated_amount), 0) FROM `tabBank Transaction Payments` btp_ WHERE btp_.parent = bt.name AND btp_.parenttype = 'Bank Transaction')) <= 0.005 THEN 1 ELSE 0 END) AS reconciled,
			SUM(CASE WHEN (ABS(IFNULL(bt.withdrawal, 0) - IFNULL(bt.deposit, 0)) - (SELECT COALESCE(SUM(btp_.allocated_amount), 0) FROM `tabBank Transaction Payments` btp_ WHERE btp_.parent = bt.name AND btp_.parenttype = 'Bank Transaction')) > 0.005 AND (SELECT COALESCE(SUM(btp_.allocated_amount), 0) FROM `tabBank Transaction Payments` btp_ WHERE btp_.parent = bt.name AND btp_.parenttype = 'Bank Transaction') > 0.005 THEN 1 ELSE 0 END) AS partly
		FROM `tabBank Transaction` bt WHERE {common}
		""",
		values,
		as_dict=True,
	)[0]

	where = base + filters
	if status == "partly":
		# part of the line is matched, the rest still open
		where.append("(ABS(IFNULL(bt.withdrawal, 0) - IFNULL(bt.deposit, 0)) - (SELECT COALESCE(SUM(btp_.allocated_amount), 0) FROM `tabBank Transaction Payments` btp_ WHERE btp_.parent = bt.name AND btp_.parenttype = 'Bank Transaction')) > 0.005 AND (SELECT COALESCE(SUM(btp_.allocated_amount), 0) FROM `tabBank Transaction Payments` btp_ WHERE btp_.parent = bt.name AND btp_.parenttype = 'Bank Transaction') > 0.005")
	elif status == "unreconciled":
		where.append("(ABS(IFNULL(bt.withdrawal, 0) - IFNULL(bt.deposit, 0)) - (SELECT COALESCE(SUM(btp_.allocated_amount), 0) FROM `tabBank Transaction Payments` btp_ WHERE btp_.parent = bt.name AND btp_.parenttype = 'Bank Transaction')) > 0.005")
	elif status == "reconciled":
		where.append("(ABS(IFNULL(bt.withdrawal, 0) - IFNULL(bt.deposit, 0)) - (SELECT COALESCE(SUM(btp_.allocated_amount), 0) FROM `tabBank Transaction Payments` btp_ WHERE btp_.parent = bt.name AND btp_.parenttype = 'Bank Transaction')) <= 0.005")
	order = "ASC" if sort == "asc" else "DESC"
	rows = frappe.db.sql(
		f"""
		SELECT bt.name, bt.date, bt.description, bt.reference_number, bt.transaction_id, bt.transaction_type,
			bt.bank_party_name, bt.party_type, bt.party, bt.deposit, bt.withdrawal, bt.allocated_amount,
			(ABS(IFNULL(bt.withdrawal, 0) - IFNULL(bt.deposit, 0)) - (SELECT COALESCE(SUM(btp_.allocated_amount), 0) FROM `tabBank Transaction Payments` btp_ WHERE btp_.parent = bt.name AND btp_.parenttype = 'Bank Transaction')) AS unallocated_amount, bt.status, bt.currency
		FROM `tabBank Transaction` bt
		WHERE {" AND ".join(where)}
		ORDER BY bt.date {order}, bt.creation {order}
		LIMIT %(page_length)s OFFSET %(start)s
		""",
		values,
		as_dict=True,
	)

	links = {}
	if rows:
		for link in frappe.db.sql(
			"""
			SELECT parent, payment_document, payment_entry, allocated_amount
			FROM `tabBank Transaction Payments`
			WHERE parent IN %(names)s AND parenttype = 'Bank Transaction'
			ORDER BY idx
			""",
			{"names": [r.name for r in rows]},
			as_dict=True,
		):
			links.setdefault(link.parent, []).append(
				{"doctype": link.payment_document, "name": link.payment_entry, "allocated_amount": flt(link.allocated_amount)}
			)
		# show which invoices each linked payment settled (bank line -> payment -> invoice)
		payment_names = list({v["name"] for vs in links.values() for v in vs if v["doctype"] == "Payment Entry"})
		invoice_refs = {}
		if payment_names:
			for ref in frappe.db.sql(
				"""
				SELECT parent, reference_doctype, reference_name, allocated_amount
				FROM `tabPayment Entry Reference`
				WHERE parent IN %(names)s AND parenttype = 'Payment Entry'
				ORDER BY idx
				""",
				{"names": payment_names},
				as_dict=True,
			):
				invoice_refs.setdefault(ref.parent, []).append(
					{"doctype": ref.reference_doctype, "name": ref.reference_name, "allocated_amount": flt(ref.allocated_amount)}
				)
		for vouchers in links.values():
			for voucher in vouchers:
				if voucher["doctype"] == "Payment Entry":
					voucher["refs"] = invoice_refs.get(voucher["name"], [])

	for row in rows:
		row.date = str(row.date)
		row.amount = core._transaction_amount(row)
		row.direction = core._transaction_direction(row)
		row.is_reconciled = flt(row.unallocated_amount) <= 0
		row.vouchers = links.get(row.name, [])
		row.detected = core._detect_actions(row)[0]

	return {
		"transactions": rows,
		"counts": {
			"unreconciled": cint(counts.unreconciled),
			"reconciled": cint(counts.reconciled),
			"all": cint(counts.all_count),
			"partly": cint(counts.partly),
		},
		"start": values["start"],
		"page_length": values["page_length"],
	}


# ---------------------------------------------------------------------------
# candidates for one transaction
# ---------------------------------------------------------------------------


def _clean_party_segment(segment):
	words = [w for w in re.split(r"[^A-Za-z&]+", segment or "") if w]
	words = [w for w in words if w.upper() not in NARRATION_STOPWORDS and len(w) >= 2]
	return " ".join(words).strip()


def _narration_name_segments(text):
	text = text or ""
	segments = []
	# SBI/PNB style ".... --Party Name" and UPI style "UPI/123/NAME/okaxis"
	for part in re.split(r"--|/|\||:|\bTO\b|\bFROM\b|\bBY\b", text, flags=re.I):
		cleaned = _clean_party_segment(part)
		if len(cleaned) >= 4 and re.search(r"[A-Za-z]{3,}", cleaned):
			segments.append(cleaned)
	return sorted(set(segments), key=len, reverse=True)[:5]


@frappe.whitelist()
def detect_party(bank_transaction):
	txn = _get_txn(bank_transaction)
	if txn.party_type and txn.party:
		return {"party_type": txn.party_type, "party": txn.party, "confidence": 100, "source": "bank"}
	# the supplier name is often in the Reference Number too ("TRANSFER TO 4698... / Party Name")
	text = " ".join(filter(None, [txn.bank_party_name, txn.description, txn.reference_number]))
	segments = _narration_name_segments(text)
	if not segments:
		return None
	order = ["Customer", "Supplier", "Employee"] if flt(txn.deposit) > 0 else ["Supplier", "Employee", "Customer"]
	label = {"Customer": "customer_name", "Supplier": "supplier_name", "Employee": "employee_name"}
	best = None
	for party_type in order:
		if not frappe.db.exists("DocType", party_type) or not frappe.has_permission(party_type, "read"):
			continue
		field = label[party_type]
		for segment in segments:
			tokens = [t for t in segment.upper().split() if len(t) >= 3]
			if not tokens:
				continue
			# the two longest words: one may be spelt differently in the books (Shakthi / Shakti)
			anchors = sorted(set(tokens) - NARRATION_STOPWORDS, key=len, reverse=True)[:2] or [max(tokens, key=len)]
			rows = frappe.db.sql(
				f"SELECT name, `{field}` AS label FROM `tab{party_type}` WHERE "
				+ " OR ".join([f"`{field}` LIKE %s OR name LIKE %s"] * len(anchors))
				+ " LIMIT 40",
				tuple(v for a in anchors for v in (f"%{a}%", f"%{a}%")),
				as_dict=True,
			)
			seg_tokens = set(tokens)
			for row in rows:
				party_tokens = {t for t in re.split(r"[^A-Z0-9&]+", (row.label or row.name).upper()) if len(t) >= 3}
				party_tokens -= NARRATION_STOPWORDS
				if not party_tokens:
					continue
				overlap = len(seg_tokens & party_tokens)
				ratio = overlap / max(len(party_tokens), 1)
				score = int(ratio * 100) - (5 if party_type != order[0] else 0)
				if overlap and ratio >= 0.6 and (not best or score > best["confidence"]):
					best = {"party_type": party_type, "party": row.name, "party_name": row.label, "confidence": score, "source": "narration"}
	return best


ENTRY_FILTERS = ("all", "same", "Payment Entry", "Journal Entry")


def _open_vouchers_sql(ctx, is_in):
	"""Payment / Journal Entries posted to this bank's GL account in the bank line's direction,
	with what bank lines of this account have not used yet (``amount``)."""
	sign = ">" if is_in else "<"
	return f"""
		SELECT v.doctype, v.name, v.posting_date,
			ABS(v.gl_amount) - COALESCE(a.allocated, 0) AS amount,
			ABS(v.gl_amount) AS voucher_amount,
			COALESCE(a.allocated, 0) AS allocated,
			COALESCE(pe.party_type, '') AS party_type,
			COALESCE(pe.party, je.pay_to_recd_from, '') AS party,
			COALESCE(pe.party_name, je.pay_to_recd_from, je.title, '') AS party_name,
			COALESCE(pe.reference_no, je.cheque_no, '') AS reference,
			COALESCE(pe.reference_date, je.cheque_date) AS reference_date,
			COALESCE(pe.remarks, je.user_remark, '') AS remarks,
			COALESCE(pe.payment_type, je.voucher_type, '') AS voucher_subtype
		FROM (
			SELECT gle.voucher_type AS doctype, gle.voucher_no AS name, MIN(gle.posting_date) AS posting_date,
				SUM(gle.debit_in_account_currency - gle.credit_in_account_currency) AS gl_amount
			FROM `tabGL Entry` gle
			WHERE gle.account = %(account)s AND gle.company = %(company)s AND gle.is_cancelled = 0
				AND gle.voucher_type IN ('Payment Entry', 'Journal Entry')
			GROUP BY gle.voucher_type, gle.voucher_no
			HAVING gl_amount {sign} 0
		) v
		LEFT JOIN `tabPayment Entry` pe ON v.doctype = 'Payment Entry' AND pe.name = v.name
		LEFT JOIN `tabJournal Entry` je ON v.doctype = 'Journal Entry' AND je.name = v.name
		LEFT JOIN (
			SELECT btp.payment_document, btp.payment_entry, SUM(btp.allocated_amount) AS allocated
			FROM `tabBank Transaction Payments` btp
			JOIN `tabBank Transaction` bt ON bt.name = btp.parent AND bt.docstatus = 1 AND bt.bank_account = %(bank_account)s
			WHERE btp.parenttype = 'Bank Transaction' AND btp.payment_document IN ('Payment Entry', 'Journal Entry')
			GROUP BY btp.payment_document, btp.payment_entry
		) a ON a.payment_document = v.doctype AND a.payment_entry = v.name
		-- cleared by hand (Bank Clearance) without any bank line: already done in the books
		WHERE (COALESCE(pe.clearance_date, je.clearance_date) IS NULL OR COALESCE(a.allocated, 0) > 0)
	"""


def _open_vouchers(ctx, is_in, names=None, search="", entry_type="all", amount=None, start=0, page_length=None, count=False, window=None):
	"""Open entries for a bank line, oldest first. ``is_in``: money into the bank needs entries that debit it."""
	values = {"account": ctx.account, "company": ctx.company, "bank_account": ctx.name}
	where = ["x.amount > 0.005"]
	if names:
		where.append("x.name IN %(names)s")
		values["names"] = tuple(names)
	if entry_type in VOUCHER_DOCTYPES:
		where.append("x.doctype = %(doctype)s")
		values["doctype"] = entry_type
	if amount is not None:
		where.append("ABS(x.amount - %(amount)s) <= 0.005")
		values["amount"] = flt(amount)
	if window:
		# recon_tool's window: amount within 8% (at least 10) and posting date within N days
		low, high, from_date, to_date = window
		where.append("x.amount BETWEEN %(low)s AND %(high)s AND x.posting_date BETWEEN %(from_date)s AND %(to_date)s")
		values.update({"low": low, "high": high, "from_date": from_date, "to_date": to_date})
	search = cstr(search).strip()
	if search:
		values["like"] = f"%{search}%"
		parts = [f"x.{f} LIKE %(like)s" for f in ("name", "party", "party_name", "reference", "remarks")]
		number = flt(search.replace(",", ""))
		if number and re.fullmatch(r"[\d,]+(\.\d+)?", search):
			values["number"] = number
			parts += ["ABS(x.amount - %(number)s) <= 0.5", "ABS(x.voucher_amount - %(number)s) <= 0.5"]
		where.append("(" + " OR ".join(parts) + ")")
	base = f"FROM ({_open_vouchers_sql(ctx, is_in)}) x WHERE {' AND '.join(where)}"
	if count:
		return cint(frappe.db.sql(f"SELECT COUNT(*) {base}", values)[0][0])
	limit = f"LIMIT {cint(start)}, {cint(page_length)}" if page_length else ""
	return frappe.db.sql(f"SELECT x.* {base} ORDER BY x.posting_date ASC, x.name ASC {limit}", values, as_dict=True)


def _describe_open(txn, rows):
	"""Add the match hints shown on each entry: same amount, reference, party, days apart, score."""
	txn_text = " ".join(filter(None, [txn.description, txn.reference_number, txn.transaction_id, txn.bank_party_name])).upper()
	txn_refs = core._extract_refs(txn_text)
	txn_words = set(re.findall(r"[A-Z]{3,}", txn_text)) - NARRATION_STOPWORDS
	left = flt(txn.unallocated_amount)
	out = []
	for row in rows:
		ref = cstr(row.reference).upper().strip()
		ref_match = bool(
			(ref and len(ref) >= 4 and (ref in txn_text or core._extract_refs(ref) & txn_refs)) or row.name.upper() in txn_text
		)
		party_words = set(re.findall(r"[A-Z]{3,}", cstr(row.party_name or row.party).upper())) - NARRATION_STOPWORDS
		party_match = bool(party_words & txn_words)
		gap = abs((getdate(row.posting_date) - getdate(txn.date)).days) if row.posting_date and txn.date else None
		amount_match = abs(flt(row.amount) - left) <= 0.005
		score = (50 if amount_match else 0) + (30 if ref_match else 0) + (15 if party_match else 0)
		if gap is not None:
			score += 10 if gap == 0 else 7 if gap <= 3 else 4 if gap <= 10 else 1 if gap <= 30 else 0
		out.append(
			{
				"doctype": row.doctype,
				"name": row.name,
				"posting_date": str(row.posting_date or ""),
				"amount": flt(row.amount),
				"voucher_amount": flt(row.voucher_amount),
				"allocated": flt(row.allocated),
				"party_type": row.party_type or None,
				"party": row.party or None,
				"party_name": row.party_name or row.party or None,
				"reference": row.reference or None,
				"reference_date": str(row.reference_date) if row.reference_date else None,
				"remarks": row.remarks or None,
				"voucher_subtype": row.voucher_subtype or None,
				"amount_match": amount_match,
				"reference_match": ref_match,
				"party_match": party_match,
				"date_match": gap == 0,
				"date_gap": gap,
				"score": score,
			}
		)
	return out


@frappe.whitelist()
def get_match_candidates(bank_transaction, search="", entry_type="all", start=0, page_length=50):
	"""Right pane: Best Match suggestions (same amount, ranked by reference / party / date) and every
	open Payment / Journal Entry of this bank account in the line's direction, oldest first.
	Nothing is reconciled here: the user picks."""
	txn = _get_txn(bank_transaction)
	ctx = core._bank_account_context(txn.bank_account)
	is_in = flt(txn.deposit) > flt(txn.withdrawal)
	entry_type = entry_type if entry_type in ENTRY_FILTERS else "all"
	start, page_length = cint(start), min(cint(page_length) or 50, 200)
	left = flt(txn.unallocated_amount)

	def window(days):
		delta = max(10, left * 0.08)
		return (max(0, left - delta), left + delta, add_days(txn.date, -days), add_days(txn.date, days))

	best = []
	if start == 0 and left > 0.005:
		same = _describe_open(txn, _open_vouchers(ctx, is_in, amount=left, page_length=100, window=window(30)))
		same.sort(key=lambda r: (-r["score"], r["date_gap"] if r["date_gap"] is not None else 99999, r["posting_date"]))
		best = same[:3]

	amount = left if entry_type == "same" else None
	# no search: only entries recon_tool would offer (close amount, within 15 days); a search looks at all
	win = None if cstr(search).strip() else window(15)
	rows = _open_vouchers(ctx, is_in, search=search, entry_type=entry_type, amount=amount, start=start, page_length=page_length + 1, window=win)
	has_more = len(rows) > page_length
	entries = _describe_open(txn, rows[:page_length])
	total = _open_vouchers(ctx, is_in, search=search, entry_type=entry_type, amount=amount, count=True, window=win) if start == 0 else None

	# the same amount in/out of another own account within 3 days -> likely the other side of a transfer
	transfer_pair = None
	if left > 0:
		try:
			pair = core._find_internal_transfer_pair(ctx, frappe._dict(txn.as_dict()))
			if pair:
				transfer_pair = {"name": pair.name, "bank_account": pair.bank_account, "date": str(pair.date)}
		except Exception:
			transfer_pair = None

	return {
		"transaction": _txn_summary(txn.as_dict()),
		"best": best,
		"entries": entries,
		"total": total,
		"start": start,
		"page_length": page_length,
		"has_more": has_more,
		"transfer_pair": transfer_pair,
		"detected": core._detect_actions(txn.as_dict()),
		"linked": [
			{"doctype": p.payment_document, "name": p.payment_entry, "allocated_amount": flt(p.allocated_amount)}
			for p in txn.payment_entries
		],
	}


def _check_open(txn, vouchers):
	"""Stop a voucher that another bank line already used, that runs the other way, or that is not
	on this bank account. (ERPNext silently drops an already used voucher, leaving nothing matched.)"""
	ctx = core._bank_account_context(txn.bank_account)
	is_in = flt(txn.deposit) > flt(txn.withdrawal)
	linked = {(r.payment_document, r.payment_entry) for r in txn.payment_entries}
	todo = [(v.get("doctype"), v.get("name")) for v in vouchers if (v.get("doctype"), v.get("name")) not in linked]
	if not todo:
		frappe.throw(_("These entries are already linked to this bank line"))
	open_keys = {(r.doctype, r.name) for r in _open_vouchers(ctx, is_in, names=[n for _d, n in todo])}
	for doctype, name in todo:
		if (doctype, name) in open_keys:
			continue
		used = frappe.get_all(
			"Bank Transaction Payments",
			filters={"payment_document": doctype, "payment_entry": name, "parenttype": "Bank Transaction", "docstatus": 1},
			pluck="parent",
		)
		if used:
			frappe.throw(_("{0} {1} is already reconciled with bank line {2}").format(_(doctype), name, ", ".join(sorted(set(used)))))
		frappe.throw(
			_("{0} {1} cannot be matched with this bank line: it is not a {2} entry on {3}, or it was already cleared").format(
				_(doctype), name, _("money in") if is_in else _("money out"), ctx.account
			)
		)


@frappe.whitelist()
def get_open_invoices(party_type, party, company):
	if party_type not in ("Customer", "Supplier") or not party:
		return []
	doctype = "Sales Invoice" if party_type == "Customer" else "Purchase Invoice"
	field = "customer" if party_type == "Customer" else "supplier"
	core._check_perm(doctype)
	return frappe.get_all(
		doctype,
		filters={field: party, "company": company, "docstatus": 1, "outstanding_amount": [">", 0]},
		fields=["name", "posting_date", "due_date", "grand_total", "outstanding_amount", "bill_no" if doctype == "Purchase Invoice" else "po_no as bill_no"],
		order_by="posting_date asc",
		limit_page_length=50,
	)


# ---------------------------------------------------------------------------
# reconcile / undo
# ---------------------------------------------------------------------------


def _clean_deductions(deductions, company):
	"""Other charges / deductions rows (bank charges, TDS ...). As in ERPNext, a positive amount
	is debited to the account and a negative amount credited."""
	rows = []
	for d in core._as_json(deductions, []) or []:
		account, amount = d.get("account"), flt(d.get("amount"), 2)
		if not account and not amount:
			continue
		if not account:
			frappe.throw(_("Choose the account for each charge or deduction"))
		if not amount:
			frappe.throw(_("Enter the amount for {0}").format(account))
		core._validate_company_account(account, company, _("Charges / Deductions account"))
		rows.append(
			{
				"account": account,
				"cost_center": d.get("cost_center") or _default_cost_center(company),
				"description": cstr(d.get("description")).strip()[:140] or None,
				"amount": amount,
			}
		)
	return rows


def _make_payment(
	txn,
	party_type=None,
	party=None,
	invoices=None,
	amount=None,
	posting_date=None,
	reference_date=None,
	reference_no=None,
	mode_of_payment=None,
	remarks=None,
	party_account=None,
	deductions=None,
):
	"""Create and submit one Payment Entry for the bank line.

	Ticked invoices are settled in the order given (oldest due first from the screen) and are
	referenced on the Payment Entry, so each invoice shows the payment under Connections and its
	outstanding goes down. What is left stays with the party as an advance. Other charges /
	deductions (bank charges, TDS) are booked to their own accounts."""
	from erpnext.accounts.doctype.payment_entry.payment_entry import get_payment_entry
	from erpnext.accounts.party import get_party_account as default_party_account

	ctx = core._bank_account_context(txn.bank_account)
	core._check_perm("Payment Entry", "create")
	direction = "Receive" if flt(txn.deposit) > 0 else "Pay"
	bank_amount = flt(amount, 2) or flt(txn.unallocated_amount, 2)
	if bank_amount <= 0:
		frappe.throw(_("Amount must be greater than zero"))
	posting_date = getdate(posting_date) if posting_date else getdate(txn.date)
	reference_date = getdate(reference_date) if reference_date else posting_date
	invoices = [frappe._dict(i) for i in (invoices or [])]
	doctype = None

	if invoices:
		doctypes = {i.doctype for i in invoices}
		if len(doctypes) != 1 or not doctypes <= set(INVOICE_DOCTYPES):
			frappe.throw(_("Select invoices of one type (all Sales or all Purchase) to record one payment"))
		doctype = doctypes.pop()
		party_field = "customer" if doctype == "Sales Invoice" else "supplier"
		parties = {frappe.db.get_value(doctype, i.name, party_field) for i in invoices}
		if len(parties) != 1:
			frappe.throw(_("All selected invoices must belong to the same party"))
		if party and party not in parties:
			frappe.throw(_("The ticked invoices belong to {0}, not {1}").format(next(iter(parties)), party))
		if doctype == "Sales Invoice" and direction != "Receive":
			frappe.throw(_("A Sales Invoice can only be matched with money received (a deposit)"))
		if doctype == "Purchase Invoice" and direction != "Pay":
			frappe.throw(_("A Purchase Invoice can only be matched with money paid out (a withdrawal)"))
		pe = get_payment_entry(doctype, invoices[0].name, bank_account=ctx.account, reference_date=reference_date)
		if pe.paid_from_account_currency != pe.paid_to_account_currency:
			frappe.throw(_("Multi-currency payments are not supported from this screen. Please create the Payment Entry manually."))
		booked_to = pe.paid_from if direction == "Receive" else pe.paid_to
		if party_account and party_account != booked_to:
			frappe.throw(
				_("The ticked invoices are booked to {0}. Choose that account, or untick the invoices to keep the amount as an advance.").format(booked_to)
			)
		pe.set("references", [])
	else:
		if party_type not in core.PARTY_DOCTYPES or not party:
			frappe.throw(_("Choose the party"))
		account = party_account or default_party_account(party_type, party, ctx.company)
		if not account:
			frappe.throw(_("Set a default receivable / payable account for {0}").format(party))
		core._validate_company_account(account, ctx.company, _("Party account"))
		pe = frappe.new_doc("Payment Entry")
		pe.company = ctx.company
		pe.payment_type = direction
		pe.party_type = party_type
		pe.party = party
		if direction == "Receive":
			pe.paid_from, pe.paid_to = account, ctx.account
		else:
			pe.paid_from, pe.paid_to = ctx.account, account

	pe.posting_date = posting_date
	pe.reference_date = reference_date
	pe.reference_no = _ref_no(txn, reference_no)
	pe.bank_account = ctx.name
	pe.mode_of_payment = mode_of_payment or pe.get("mode_of_payment")
	if cstr(remarks).strip():
		# typed by the user; left empty, ERPNext writes its usual remarks (party, amount, reference)
		pe.custom_remarks = 1
		pe.remarks = cstr(remarks).strip()
	pe.set("deductions", [])
	for row in _clean_deductions(deductions, ctx.company):
		pe.append("deductions", row)
	total_deductions = sum(flt(d.amount) for d in pe.deductions)
	# money in: the party settles the bank amount plus what they deducted (TDS, charges);
	# money out: the party gets the bank amount less the charges
	party_amount = flt(bank_amount + total_deductions if direction == "Receive" else bank_amount - total_deductions, 2)
	if party_amount <= 0:
		frappe.throw(_("Charges and deductions cannot be more than the amount of the bank line"))

	remaining = party_amount
	for inv in invoices:
		details = frappe.db.get_value(doctype, inv.name, ["grand_total", "outstanding_amount", "due_date"], as_dict=True)
		allocated = min(flt(details.outstanding_amount), remaining)
		if allocated <= 0:
			continue
		pe.append(
			"references",
			{
				"reference_doctype": doctype,
				"reference_name": inv.name,
				"total_amount": details.grand_total,
				"outstanding_amount": details.outstanding_amount,
				"allocated_amount": allocated,
				"due_date": details.due_date,
			},
		)
		remaining -= allocated
	pe.paid_amount = bank_amount
	pe.received_amount = bank_amount
	pe.base_paid_amount = bank_amount
	pe.base_received_amount = bank_amount
	if invoices:
		pe.set_amounts()
	pe.insert()
	pe.submit()
	_mark_partly_paid([(r.reference_doctype, r.reference_name) for r in pe.references])
	return pe.name


def _total_due(doc):
	return flt(doc.grand_total if doc.get("disable_rounded_total") else (doc.rounded_total or doc.grand_total))


def _mark_partly_paid(invoices):
	"""A Purchase / Sales Invoice paid in part shows "Partly Paid" even when its due date has passed
	(ERPNext would show "Overdue"). Only the status field changes; amounts and ledgers are untouched."""
	for doctype, name in set(invoices):
		if doctype not in INVOICE_DOCTYPES:
			continue
		row = frappe.db.get_value(
			doctype, name, ["docstatus", "status", "outstanding_amount", "grand_total", "rounded_total", "disable_rounded_total"], as_dict=True
		)
		if row and row.docstatus == 1 and row.status == "Overdue" and 0 < flt(row.outstanding_amount) < _total_due(row) - 0.005:
			frappe.db.set_value(doctype, name, "status", "Partly Paid", update_modified=False)


def _invoices_of_vouchers(vouchers):
	out = []
	for v in vouchers:
		if v.get("doctype") == "Payment Entry":
			out += frappe.get_all(
				"Payment Entry Reference",
				filters={"parent": v.get("name"), "parenttype": "Payment Entry", "reference_doctype": ["in", INVOICE_DOCTYPES]},
				fields=["reference_doctype", "reference_name"],
				as_list=True,
			)
	return out


def keep_partly_paid():
	"""Daily, after ERPNext's own job turns partly paid invoices past due into "Overdue": put back
	"Partly Paid" on those paid through a reconciled bank line. Off unless the site has
	``rtt_keep_partly_paid: 1`` in site_config.json."""
	if not frappe.conf.get("rtt_keep_partly_paid"):
		return
	for doctype in INVOICE_DOCTYPES:
		rows = frappe.db.sql(
			f"""
			SELECT DISTINCT inv.name
			FROM `tab{doctype}` inv
			JOIN `tabPayment Entry Reference` per ON per.reference_doctype = %(doctype)s AND per.reference_name = inv.name
			JOIN `tabPayment Entry` pe ON pe.name = per.parent AND pe.docstatus = 1
			JOIN `tabBank Transaction Payments` btp ON btp.payment_document = 'Payment Entry' AND btp.payment_entry = pe.name
			JOIN `tabBank Transaction` bt ON bt.name = btp.parent AND bt.docstatus = 1
			WHERE inv.docstatus = 1 AND inv.status = 'Overdue' AND inv.outstanding_amount > 0
			""",
			{"doctype": doctype},
		)
		_mark_partly_paid([(doctype, r[0]) for r in rows])
	frappe.db.commit()


def _payment_against_invoices(txn, invoices, **kwargs):
	"""Pay & Reconcile / auto match: a Payment Entry for the bank line against these invoices."""
	if not invoices:
		frappe.throw(_("Select at least one invoice"))
	return _make_payment(txn, invoices=invoices, **kwargs)


@frappe.whitelist()
def reconcile(bank_transaction, vouchers):
	"""Reconcile a bank line with existing vouchers and/or invoices (one click)."""
	vouchers = core._as_json(vouchers, []) or []
	if not vouchers:
		frappe.throw(_("Select at least one entry"))
	txn = core._get_transaction_doc(bank_transaction)
	txn.check_permission("write")
	invoices = [v for v in vouchers if (v.get("doctype") in INVOICE_DOCTYPES)]
	others = [v for v in vouchers if v.get("doctype") not in INVOICE_DOCTYPES]
	if flt(txn.unallocated_amount) <= 0.005:
		frappe.throw(_("Bank line {0} is already fully reconciled").format(txn.name))
	if others:
		_check_open(txn, others)
	created = []
	if invoices:
		name = _payment_against_invoices(txn, invoices)
		created.append({"doctype": "Payment Entry", "name": name, "invoices": [i.get("name") for i in invoices]})
		others.append({"doctype": "Payment Entry", "name": name})
	result = core.reconcile_transaction(bank_transaction, others)
	# an existing Payment Entry made against invoices: those paid in part show "Partly Paid"
	_mark_partly_paid(_invoices_of_vouchers(others))
	frappe.db.commit()
	result["created"] = created
	return result


@frappe.whitelist()
def unreconcile(bank_transaction, cancel_vouchers=None):
	"""Undo: the bank line goes back to Unreconciled and every Payment / Journal Entry linked to it is
	cancelled, so a fresh entry can be made. An entry also used by another bank line is only unlinked
	from this one (cancelling it would break the other line)."""
	txn = _get_txn(bank_transaction, "write")
	linked = [(r.payment_document, r.payment_entry) for r in txn.payment_entries if r.payment_document in VOUCHER_DOCTYPES]
	txn.remove_payment_entries()
	cancelled, kept = [], []
	for doctype, name in linked:
		others = frappe.get_all(
			"Bank Transaction Payments",
			filters={"payment_document": doctype, "payment_entry": name, "parenttype": "Bank Transaction", "docstatus": 1, "parent": ["!=", txn.name]},
			pluck="parent",
		)
		if others:
			kept.append(name)
			continue
		doc = frappe.get_doc(doctype, name)
		if doc.docstatus == 1:
			doc.check_permission("cancel")
			doc.cancel()
			cancelled.append(name)
	frappe.db.commit()
	return {"status": "ok", "bank_transaction": txn.name, "cancelled": cancelled, "kept": kept}


@frappe.whitelist()
def create_payment(
	bank_transaction,
	party_type,
	party,
	invoices=None,
	mode_of_payment=None,
	reference_no=None,
	remarks=None,
	amount=None,
	posting_date=None,
	reference_date=None,
	party_account=None,
	deductions=None,
):
	"""Record Payment: a submitted Payment Entry for the bank line, allocated to the ticked
	invoices (oldest first) with the rest kept as an advance, then reconciled."""
	txn = core._get_transaction_doc(bank_transaction)
	txn.check_permission("write")
	invoices = core._as_json(invoices, []) or []
	name = _make_payment(
		txn,
		party_type=party_type,
		party=party,
		invoices=invoices,
		amount=amount,
		posting_date=posting_date,
		reference_date=reference_date,
		reference_no=reference_no,
		mode_of_payment=mode_of_payment,
		remarks=remarks,
		party_account=party_account,
		deductions=deductions,
	)
	result = core.reconcile_transaction(bank_transaction, [{"doctype": "Payment Entry", "name": name}])
	return {
		"status": "ok",
		"doctype": "Payment Entry",
		"name": name,
		"invoices": [i.get("name") for i in invoices],
		"reconciliation": result,
	}


def _journal_from_rows(txn, rows, entry_type, template, posting_date, reference_date, reference_no, remarks):
	"""Journal Entry from the Bank Entry rows: party, account, cost center, row remark, debit, credit."""
	ctx = core._bank_account_context(txn.bank_account)
	core._check_perm("Journal Entry", "create")
	rows = [r for r in rows if r.get("account") or flt(r.get("debit")) or flt(r.get("credit"))]
	cleaned = core._clean_journal_account_rows(rows, ctx.company)
	if len(cleaned) < 2:
		frappe.throw(_("Add at least two accounting rows"))
	debit = sum(flt(r["debit_in_account_currency"]) for r in cleaned)
	credit = sum(flt(r["credit_in_account_currency"]) for r in cleaned)
	if flt(debit, 2) <= 0 or flt(debit, 2) != flt(credit, 2):
		frappe.throw(_("Debit and Credit totals must match"))
	if not any(r["account"] == ctx.account for r in cleaned):
		frappe.throw(_("One accounting row must use the selected bank account GL {0}").format(ctx.account))
	for src, row in zip(rows, cleaned):
		cost_center = src.get("cost_center") or core._pl_cost_center(row["account"], ctx.company)
		if cost_center:
			row["cost_center"] = cost_center
		if cstr(src.get("remark")).strip():
			row["user_remark"] = cstr(src.get("remark")).strip()

	doc = frappe.new_doc("Journal Entry")
	doc.company = ctx.company
	doc.voucher_type = entry_type
	doc.posting_date = posting_date
	doc.cheque_no = reference_no
	doc.cheque_date = reference_date or posting_date
	doc.user_remark = remarks
	if template:
		core._apply_journal_template_header(doc, template, ctx.company)
		doc.voucher_type = entry_type or doc.voucher_type
	for row in cleaned:
		doc.append("accounts", row)
	core._insert_and_submit_journal_entry(doc)
	return doc.name


@frappe.whitelist()
def create_bank_entry(
	bank_transaction,
	entry_type="Bank Entry",
	account=None,
	rows=None,
	template=None,
	principal_amount=None,
	interest_amount=None,
	reference_no=None,
	remarks=None,
	amount=None,
	posting_date=None,
	reference_date=None,
):
	"""Bank Entry: Journal Entry (one account, several rows, contra or loan EMI), then reconcile."""
	txn = core._get_transaction_doc(bank_transaction)
	txn.check_permission("write")
	amount = flt(amount) or flt(txn.unallocated_amount)
	posting_date = getdate(posting_date) if posting_date else getdate(txn.date)
	reference_date = getdate(reference_date) if reference_date else posting_date
	reference_no = _ref_no(txn, reference_no)
	narration = cstr(remarks).strip() or txn.description
	if entry_type == "Loan":
		return core.create_voucher(
			voucher_type="Loan",
			bank_account=txn.bank_account,
			amount=amount,
			date=posting_date,
			narration=narration,
			reference_number=reference_no,
			bank_transaction=bank_transaction,
			journal_template=template,
			principal_amount=principal_amount,
			interest_amount=interest_amount,
			reference_date=reference_date,
		)
	entry_type = entry_type if entry_type in ("Bank Entry", "Contra Entry", "Journal Entry") else "Bank Entry"
	rows = core._as_json(rows, []) or []
	if not rows:
		return core.create_voucher(
			voucher_type="Journal Entry",
			bank_account=txn.bank_account,
			amount=amount,
			date=posting_date,
			entry_type=entry_type,
			counterparty_account=account,
			journal_template=template,
			narration=narration,
			reference_number=reference_no,
			bank_transaction=bank_transaction,
		)
	name = _journal_from_rows(txn, rows, entry_type, template, posting_date, reference_date, reference_no, narration)
	result = core.reconcile_transaction(bank_transaction, [{"doctype": "Journal Entry", "name": name}])
	return {"status": "ok", "doctype": "Journal Entry", "name": name, "reconciliation": result}


@frappe.whitelist()
def create_transfer(
	bank_transaction,
	other_bank_account,
	mode_of_payment=None,
	reference_no=None,
	remarks=None,
	amount=None,
	posting_date=None,
	reference_date=None,
):
	"""Transfer between own bank accounts; also reconciles the opposite line if it is unique."""
	txn = core._get_transaction_doc(bank_transaction)
	txn.check_permission("write")
	is_out = flt(txn.withdrawal) > 0
	from_acc = txn.bank_account if is_out else other_bank_account
	to_acc = other_bank_account if is_out else txn.bank_account
	posting_date = getdate(posting_date) if posting_date else getdate(txn.date)
	custom = cstr(remarks).strip()
	result = core.create_internal_transfer(
		bank_transaction=bank_transaction,
		from_bank_account=from_acc,
		to_bank_account=to_acc,
		amount=flt(amount) or flt(txn.unallocated_amount),
		date=posting_date,
		reference_number=_ref_no(txn, reference_no),
		mode=mode_of_payment,
		remarks=custom or txn.description,
		reference_date=getdate(reference_date) if reference_date else posting_date,
		custom_remarks=1 if custom else 0,
	)
	pair = None
	try:
		ctx = core._bank_account_context(txn.bank_account)
		candidate = core._find_internal_transfer_pair(ctx, frappe._dict(txn.as_dict()))
		if candidate and candidate.bank_account == other_bank_account:
			core.reconcile_transaction(candidate.name, [{"doctype": "Payment Entry", "name": result["name"]}])
			pair = candidate.name
	except Exception:
		frappe.log_error(frappe.get_traceback(), "Recon Tool Test Transfer Pair")
	result["pair"] = pair
	return result


# ---------------------------------------------------------------------------
# reports: statement, clearance summary, incorrectly cleared
# ---------------------------------------------------------------------------


@frappe.whitelist()
def get_reconciliation_statement(bank_account, to_date):
	ctx = core._bank_account_context(bank_account)
	core._check_perm("GL Entry")
	from erpnext.accounts.report.bank_reconciliation_statement import bank_reconciliation_statement as brs
	from erpnext.accounts.utils import get_balance_on

	filters = frappe._dict(company=ctx.company, account=ctx.account, report_date=to_date, include_pos_transactions=0)
	rows = brs.get_entries(filters)
	gl_balance = flt(get_balance_on(ctx.account, to_date))
	total_debit = sum(flt(r.get("debit")) for r in rows)
	total_credit = sum(flt(r.get("credit")) for r in rows)
	incorrect = flt(brs.get_amounts_not_reflected_in_system(filters))
	calculated = gl_balance - total_debit + total_credit + incorrect
	statement, source = _statement_balance_on(bank_account, to_date)
	for r in rows:
		r["posting_date"] = str(r.get("posting_date") or "")
		r["ref_date"] = str(r.get("ref_date") or "") if r.get("ref_date") else None
		r["clearance_date"] = str(r.get("clearance_date") or "") if r.get("clearance_date") else None
	return {
		"account_name": ctx.account_name,
		"gl_account": ctx.account,
		"to_date": str(getdate(to_date)),
		"gl_balance": gl_balance,
		"outstanding_debit": total_debit,
		"outstanding_credit": total_credit,
		"outstanding_net": total_debit - total_credit,
		"incorrectly_cleared": incorrect,
		"calculated_balance": calculated,
		"statement_balance": statement,
		"statement_source": source,
		"difference": (flt(statement) - calculated) if statement is not None else None,
		"rows": rows,
	}


def _bank_vouchers(ctx, from_date, to_date, cleared=False, extra="", filter_posting=True):
	"""Payment/Journal Entries posted against the bank GL account.

	``extra`` may reference %(from_date)s / %(to_date)s and uses ``{alias}``
	as the column prefix placeholder."""
	values = {"account": ctx.account, "company": ctx.company, "from_date": from_date, "to_date": to_date}

	def conditions(alias):
		parts = []
		if filter_posting:
			parts.append(f"AND {alias}posting_date BETWEEN %(from_date)s AND %(to_date)s")
		if cleared:
			parts.append(f"AND {alias}clearance_date IS NOT NULL")
		if extra:
			parts.append(extra.replace("{alias}", alias))
		return " ".join(parts)

	je = frappe.db.sql(
		f"""
		SELECT 'Journal Entry' AS doctype, jv.name, jv.posting_date, jv.cheque_no AS reference_no,
			jv.clearance_date, MAX(jvd.against_account) AS against,
			SUM(jvd.debit_in_account_currency) AS debit, SUM(jvd.credit_in_account_currency) AS credit
		FROM `tabJournal Entry Account` jvd
		INNER JOIN `tabJournal Entry` jv ON jv.name = jvd.parent
		WHERE jv.docstatus = 1 AND jvd.account = %(account)s AND jv.company = %(company)s
			AND IFNULL(jv.is_opening, 'No') = 'No' {conditions("jv.")}
		GROUP BY jv.name, jv.posting_date, jv.cheque_no, jv.clearance_date
		""",
		values,
		as_dict=True,
	)
	pe = frappe.db.sql(
		f"""
		SELECT 'Payment Entry' AS doctype, name, posting_date, reference_no, clearance_date,
			IFNULL(party_name, IFNULL(party, IF(paid_from = %(account)s, paid_to, paid_from))) AS against,
			IF(paid_to = %(account)s, received_amount, 0) AS debit,
			IF(paid_from = %(account)s, paid_amount, 0) AS credit
		FROM `tabPayment Entry`
		WHERE docstatus = 1 AND (paid_from = %(account)s OR paid_to = %(account)s) AND company = %(company)s
			{conditions("")}
		""",
		values,
		as_dict=True,
	)
	rows = list(je) + list(pe)
	rows.sort(key=lambda r: (getdate(r.posting_date), r.name))
	return rows


@frappe.whitelist()
def get_clearance_summary(bank_account, from_date, to_date):
	ctx = core._bank_account_context(bank_account)
	core._check_perm("Payment Entry")
	rows = _bank_vouchers(ctx, from_date, to_date)
	links = _linked_bank_transactions([(r.doctype, r.name) for r in rows])
	to_d = getdate(to_date)
	summary = {
		"total": {"count": 0, "amount": 0},
		"cleared": {"count": 0, "amount": 0},
		"cleared_later": {"count": 0, "amount": 0},
		"not_cleared": {"count": 0, "amount": 0},
	}
	days = []
	for r in rows:
		amount = flt(r.debit) - flt(r.credit)
		r.amount = amount
		r.posting_date = str(r.posting_date)
		link = links.get((r.doctype, r.name))
		r.bank_transaction = link.parent if link else None
		if r.clearance_date:
			r.days_to_clear = (getdate(r.clearance_date) - getdate(r.posting_date)).days
			bucket = "cleared" if getdate(r.clearance_date) <= to_d else "cleared_later"
			if bucket == "cleared":
				days.append(max(r.days_to_clear, 0))
			r.clearance_date = str(r.clearance_date)
		else:
			r.days_to_clear = None
			bucket = "not_cleared"
		r.status = bucket
		summary["total"]["count"] += 1
		summary["total"]["amount"] += abs(amount)
		summary[bucket]["count"] += 1
		summary[bucket]["amount"] += abs(amount)
	summary["avg_days_to_clear"] = round(sum(days) / len(days), 1) if days else None
	return {"summary": summary, "rows": rows}


@frappe.whitelist()
def get_incorrectly_cleared(bank_account, from_date, to_date):
	"""Entries with a clearance date that cannot be trusted:
	- cleared without any bank statement line linked,
	- cleared before they were even posted,
	- clearance date differs from the linked bank line's date."""
	ctx = core._bank_account_context(bank_account)
	core._check_perm("Payment Entry")
	extra = "AND ({alias}clearance_date BETWEEN %(from_date)s AND %(to_date)s OR {alias}posting_date BETWEEN %(from_date)s AND %(to_date)s)"
	rows = _bank_vouchers(ctx, from_date, to_date, cleared=True, extra=extra, filter_posting=False)
	links = _linked_bank_transactions([(r.doctype, r.name) for r in rows])
	out = []
	for r in rows:
		reasons = []
		link = links.get((r.doctype, r.name))
		if getdate(r.clearance_date) < getdate(r.posting_date):
			reasons.append(_("Cleared Before Posting Date"))
		if not link:
			reasons.append(_("No Bank Statement Line Linked"))
		elif getdate(link.date) != getdate(r.clearance_date):
			reasons.append(_("Clearance Date Differs from Bank Line Date ({0})").format(frappe.format(link.date, "Date")))
		if not reasons:
			continue
		r.amount = flt(r.debit) - flt(r.credit)
		r.posting_date = str(r.posting_date)
		r.clearance_date = str(r.clearance_date)
		r.bank_transaction = link.parent if link else None
		r.reasons = reasons
		out.append(r)
	return {"rows": out}


@frappe.whitelist()
def reset_clearance(vouchers):
	vouchers = core._as_json(vouchers, []) or []
	done = []
	for v in vouchers:
		doctype, name = v.get("doctype"), v.get("name")
		if doctype not in VOUCHER_DOCTYPES:
			continue
		doc = frappe.get_doc(doctype, name)
		doc.check_permission("write")
		# unlink from any bank line first so the bank line shows as open again
		for parent in frappe.get_all(
			"Bank Transaction Payments",
			filters={"payment_document": doctype, "payment_entry": name, "parenttype": "Bank Transaction"},
			pluck="parent",
		):
			bt = frappe.get_doc("Bank Transaction", parent)
			for row in list(bt.payment_entries):
				if row.payment_document == doctype and row.payment_entry == name:
					bt.remove_payment_entry(row)
			bt.save()
		frappe.db.set_value(doctype, name, "clearance_date", None)
		done.append(name)
	frappe.db.commit()
	return {"reset": done}


# ---------------------------------------------------------------------------
# bank statement import: switched off for now (bank lines come in through ERPNext's
# own Bank Statement Import). Kept commented so it can be restored later; it also
# needs the commented imports at the top of this file.
# ---------------------------------------------------------------------------

#
# COLUMN_KEYWORDS = {
# 	"date": ("txn date", "transaction date", "tran date", "trans date", "posting date", "date", "value date", "value dt"),
# 	"description": ("narration", "description", "particulars", "transaction details", "transaction remarks", "remarks", "details", "transaction particulars"),
# 	"reference": ("chq./ref.no.", "chq / ref no", "chq/ref no", "ref no./cheque no.", "cheque no", "chq no", "chq.no", "ref no", "reference", "utr", "instrument", "ref"),
# 	"withdrawal": ("withdrawal amt", "withdrawal amount", "withdrawals", "withdrawal", "debit amount", "debit amt", "debit", "dr amount", "paid out", "dr"),
# 	"deposit": ("deposit amt", "deposit amount", "deposits", "deposit", "credit amount", "credit amt", "credit", "cr amount", "paid in", "cr"),
# 	"amount": ("transaction amount", "amount", "amt"),
# 	"type": ("dr/cr", "cr/dr", "dr / cr", "type", "debit/credit", "txn type"),
# 	"balance": ("closing balance", "running balance", "available balance", "balance"),
# }
#
#
# def _norm_header(value):
# 	return re.sub(r"\s+", " ", cstr(value).strip().lower().replace("\n", " "))
#
#
# def _match_column(header, key):
# 	h = _norm_header(header)
# 	if not h:
# 		return 0
# 	if key in ("withdrawal", "deposit") and re.search(r"\bdr\b", h) and re.search(r"\bcr\b", h):
# 		return 0
# 	best = 0
# 	for idx, kw in enumerate(COLUMN_KEYWORDS[key]):
# 		if h == kw:
# 			best = max(best, 100 - idx)
# 		elif len(kw) > 3 and kw in h:
# 			best = max(best, 60 - idx)
# 		elif len(kw) <= 3 and re.search(rf"(^|[^a-z]){re.escape(kw)}([^a-z]|$)", h):
# 			best = max(best, 40 - idx)
# 	return best
#
#
# def _detect_mapping(header):
# 	mapping = {}
# 	taken = set()
# 	for key in ("date", "type", "withdrawal", "deposit", "balance", "description", "reference", "amount"):
# 		scores = [(_match_column(h, key), i) for i, h in enumerate(header) if i not in taken]
# 		scores = [s for s in scores if s[0] > 0]
# 		if scores:
# 			score, idx = max(scores)
# 			# "value date" only if no better date column
# 			mapping[key] = idx
# 			taken.add(idx)
# 	if "withdrawal" in mapping and "deposit" in mapping:
# 		mapping.pop("amount", None)
# 		mapping.pop("type", None)
# 	return mapping
#
#
# def _read_table(file_url):
# 	file_doc = frappe.get_doc("File", {"file_url": file_url})
# 	file_doc.check_permission("read")
# 	content = file_doc.get_content()
# 	name = (file_doc.file_name or file_url).lower()
# 	if name.endswith(".xlsx"):
# 		from openpyxl import load_workbook
#
# 		wb = load_workbook(io.BytesIO(content), read_only=True, data_only=True)
# 		ws = wb.active
# 		return [list(r) for r in ws.iter_rows(values_only=True)]
# 	if name.endswith(".xls"):
# 		import xlrd
#
# 		book = xlrd.open_workbook(file_contents=content)
# 		sheet = book.sheet_by_index(0)
# 		rows = []
# 		for r in range(sheet.nrows):
# 			row = []
# 			for c in range(sheet.ncols):
# 				cell = sheet.cell(r, c)
# 				if cell.ctype == xlrd.XL_CELL_DATE:
# 					row.append(xlrd.xldate.xldate_as_datetime(cell.value, book.datemode))
# 				else:
# 					row.append(cell.value)
# 			rows.append(row)
# 		return rows
# 	if name.endswith(".csv") or name.endswith(".txt"):
# 		if isinstance(content, bytes):
# 			for enc in ("utf-8-sig", "cp1252", "latin-1"):
# 				try:
# 					content = content.decode(enc)
# 					break
# 				except UnicodeDecodeError:
# 					continue
# 		try:
# 			dialect = csv.Sniffer().sniff(content[:4096], delimiters=",;\t|")
# 		except csv.Error:
# 			dialect = csv.excel
# 		return [row for row in csv.reader(io.StringIO(content), dialect)]
# 	frappe.throw(_("Please upload the statement as CSV, XLSX or XLS. (PDF statements: download the Excel/CSV version from your net banking.)"))
#
#
# def _find_header(rows):
# 	best = (0, None, None)
# 	for idx, row in enumerate(rows[:60]):
# 		header = [cstr(c) for c in row]
# 		mapping = _detect_mapping(header)
# 		has_amount = ("withdrawal" in mapping and "deposit" in mapping) or "amount" in mapping
# 		score = ("date" in mapping) * 3 + has_amount * 3 + ("description" in mapping) * 2 + ("balance" in mapping) + ("reference" in mapping)
# 		if "date" in mapping and has_amount and score > best[0]:
# 			best = (score, idx, mapping)
# 	if best[1] is None:
# 		frappe.throw(_("Could not find the header row (Date / Narration / Withdrawal / Deposit) in this file."))
# 	return best[1], best[2]
#
#
# MONTHS = {m: i for i, m in enumerate(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], 1)}
#
#
# def _date_order(values):
# 	"""Decide day-first vs month-first from all date strings in the column."""
# 	day_first, month_first = 0, 0
# 	for v in values:
# 		if isinstance(v, (datetime, date)):
# 			continue
# 		m = re.match(r"^\s*(\d{1,2})[/\-. ](\d{1,2})[/\-. ](\d{2,4})", cstr(v))
# 		if m:
# 			a, b = int(m.group(1)), int(m.group(2))
# 			if a > 12:
# 				day_first += 1
# 			elif b > 12:
# 				month_first += 1
# 	if month_first > day_first:
# 		return "mdy"
# 	if day_first:
# 		return "dmy"
# 	fmt = (frappe.db.get_default("date_format") or "dd-mm-yyyy").lower()
# 	return "mdy" if fmt.startswith("mm") else "dmy"
#
#
# def _parse_date(value, order="dmy"):
# 	if value in (None, ""):
# 		return None
# 	if isinstance(value, datetime):
# 		return value.date()
# 	if isinstance(value, date):
# 		return value
# 	if isinstance(value, (int, float)) and 20000 < value < 80000:
# 		return (datetime(1899, 12, 30) + timedelta(days=float(value))).date()
# 	text = cstr(value).strip()
# 	m = re.match(r"^(\d{4})[/\-.](\d{1,2})[/\-.](\d{1,2})", text)
# 	if m:
# 		return date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
# 	m = re.match(r"^(\d{1,2})[/\-. ](\d{1,2})[/\-. ](\d{2,4})", text)
# 	if m:
# 		a, b, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
# 		y = y + 2000 if y < 100 else y
# 		d, mth = (a, b) if order == "dmy" else (b, a)
# 		try:
# 			return date(y, mth, d)
# 		except ValueError:
# 			return None
# 	m = re.match(r"^(\d{1,2})[\s\-/.]*([A-Za-z]{3})[A-Za-z]*[\s\-/.,]*(\d{2,4})", text)
# 	if m and m.group(2).lower() in MONTHS:
# 		y = int(m.group(3))
# 		y = y + 2000 if y < 100 else y
# 		try:
# 			return date(y, MONTHS[m.group(2).lower()], int(m.group(1)))
# 		except ValueError:
# 			return None
# 	m = re.match(r"^([A-Za-z]{3})[A-Za-z]*[\s\-/.]+(\d{1,2})[,\s\-/.]+(\d{2,4})", text)
# 	if m and m.group(1).lower() in MONTHS:
# 		y = int(m.group(3))
# 		y = y + 2000 if y < 100 else y
# 		try:
# 			return date(y, MONTHS[m.group(1).lower()], int(m.group(2)))
# 		except ValueError:
# 			return None
# 	return None
#
#
# def _parse_amount(value):
# 	"""Returns (amount, hint) where hint is 'cr'/'dr'/None from suffixes."""
# 	if value in (None, ""):
# 		return 0.0, None
# 	if isinstance(value, (int, float)):
# 		return float(value), None
# 	text = cstr(value).strip()
# 	hint = None
# 	if re.search(r"\bcr\.?$", text, re.I):
# 		hint = "cr"
# 	elif re.search(r"\bdr\.?$", text, re.I):
# 		hint = "dr"
# 	negative = text.startswith("(") and text.endswith(")") or text.startswith("-") or text.endswith("-")
# 	digits = re.sub(r"[^0-9.]", "", text)
# 	if not digits or digits == ".":
# 		return 0.0, hint
# 	try:
# 		amount = float(digits)
# 	except ValueError:
# 		return 0.0, hint
# 	return (-amount if negative else amount), hint
#
#
# def _parse_statement(rows, header_idx, mapping):
# 	body = rows[header_idx + 1 :]
# 	order = _date_order([r[mapping["date"]] for r in body if len(r) > mapping["date"]])
#
# 	def cell(row, key):
# 		idx = mapping.get(key)
# 		if idx is None or idx >= len(row):
# 			return None
# 		return row[idx]
#
# 	parsed, skipped = [], 0
# 	for row in body:
# 		if not row or all(c in (None, "") for c in row):
# 			continue
# 		txn_date = _parse_date(cell(row, "date"), order)
# 		if not txn_date:
# 			skipped += 1
# 			continue
# 		deposit = withdrawal = 0.0
# 		if "withdrawal" in mapping or "deposit" in mapping:
# 			w, _w = _parse_amount(cell(row, "withdrawal"))
# 			d, _d = _parse_amount(cell(row, "deposit"))
# 			withdrawal, deposit = abs(w), abs(d)
# 		else:
# 			amount, hint = _parse_amount(cell(row, "amount"))
# 			type_text = re.sub(r"[^a-z]", "", cstr(cell(row, "type")).lower())
# 			if type_text in ("cr", "c", "credit", "dep", "deposit") or hint == "cr":
# 				deposit = abs(amount)
# 			elif type_text in ("dr", "d", "debit", "wd", "wdl", "withdrawal") or hint == "dr":
# 				withdrawal = abs(amount)
# 			elif amount < 0:
# 				withdrawal = abs(amount)
# 			else:
# 				deposit = amount
# 		if not deposit and not withdrawal:
# 			skipped += 1
# 			continue
# 		balance_raw = cell(row, "balance")
# 		balance = None
# 		if balance_raw not in (None, ""):
# 			b, b_hint = _parse_amount(balance_raw)
# 			balance = -abs(b) if b_hint == "dr" else b
# 		reference = cstr(cell(row, "reference")).strip()
# 		if reference.endswith(".0") and reference[:-2].isdigit():
# 			reference = reference[:-2]
# 		parsed.append(
# 			{
# 				"date": str(txn_date),
# 				"description": re.sub(r"\s+", " ", cstr(cell(row, "description")).strip())[:1000],
# 				"reference_number": reference[:140] or None,
# 				"deposit": flt(deposit, 2),
# 				"withdrawal": flt(withdrawal, 2),
# 				"balance": flt(balance, 2) if balance is not None else None,
# 			}
# 		)
# 	return parsed, skipped
#
#
# def _dup_key(bank_account, row):
# 	return (
# 		str(row["date"]),
# 		flt(row["deposit"], 2),
# 		flt(row["withdrawal"], 2),
# 		cstr(row.get("reference_number")).strip().upper() or re.sub(r"\W+", "", cstr(row.get("description")).upper())[:60],
# 	)
#
#
# def _mark_duplicates(bank_account, parsed):
# 	if not parsed:
# 		return
# 	dates = [r["date"] for r in parsed]
# 	existing = frappe.db.sql(
# 		"""
# 		SELECT date, deposit, withdrawal, reference_number, description
# 		FROM `tabBank Transaction`
# 		WHERE bank_account = %s AND docstatus < 2 AND date BETWEEN %s AND %s
# 		""",
# 		(bank_account, min(dates), max(dates)),
# 		as_dict=True,
# 	)
# 	db_counts = Counter(_dup_key(bank_account, {**r, "date": str(r.date)}) for r in existing)
# 	seen = Counter()
# 	for row in parsed:
# 		key = _dup_key(bank_account, row)
# 		seen[key] += 1
# 		row["duplicate"] = seen[key] <= db_counts.get(key, 0)
#
#
# def _statement_payload(file_url, bank_account, mapping=None):
# 	core._bank_account_context(bank_account)
# 	rows = _read_table(file_url)
# 	header_idx, detected = _find_header(rows)
# 	if mapping:
# 		mapping = {k: cint(v) for k, v in (core._as_json(mapping, {}) or {}).items() if v not in (None, "", -1, "-1")}
# 	else:
# 		mapping = detected
# 	parsed, skipped = _parse_statement(rows, header_idx, mapping)
# 	_mark_duplicates(bank_account, parsed)
# 	header = [cstr(c) for c in rows[header_idx]]
# 	return header, mapping, parsed, skipped
#
#
# @frappe.whitelist()
# def preview_statement(file_url, bank_account, mapping=None):
# 	core._check_perm("Bank Transaction", "create")
# 	header, mapping, parsed, skipped = _statement_payload(file_url, bank_account, mapping)
# 	new_rows = [r for r in parsed if not r["duplicate"]]
# 	with_balance = [r for r in parsed if r["balance"] is not None]
# 	return {
# 		"header": header,
# 		"mapping": mapping,
# 		"rows": parsed[:300],
# 		"total": len(parsed),
# 		"new": len(new_rows),
# 		"duplicates": len(parsed) - len(new_rows),
# 		"skipped": skipped,
# 		"from_date": min((r["date"] for r in parsed), default=None),
# 		"to_date": max((r["date"] for r in parsed), default=None),
# 		"total_in": sum(r["deposit"] for r in new_rows),
# 		"total_out": sum(r["withdrawal"] for r in new_rows),
# 		"closing_balance": with_balance[-1]["balance"] if with_balance else None,
# 	}
#
#
# @frappe.whitelist()
# def import_statement(file_url, bank_account, mapping=None, auto_reconcile=1, threshold=None, include_transfers=1, invoice_payments=0):
# 	core._check_perm("Bank Transaction", "create")
# 	ctx = core._bank_account_context(bank_account)
# 	header, mapping, parsed, skipped = _statement_payload(file_url, bank_account, mapping)
# 	if len(parsed) > 3000:
# 		frappe.throw(_("Please import at most 3000 lines at a time (split the statement by month)."))
# 	currency = _currency_of(ctx.account)
# 	created, errors = [], []
# 	for idx, row in enumerate(parsed, 1):
# 		if row["duplicate"]:
# 			continue
# 		try:
# 			doc = frappe.new_doc("Bank Transaction")
# 			doc.bank_account = bank_account
# 			doc.company = ctx.company
# 			doc.date = row["date"]
# 			doc.deposit = row["deposit"]
# 			doc.withdrawal = row["withdrawal"]
# 			doc.description = row["description"]
# 			doc.reference_number = row["reference_number"]
# 			if currency and doc.meta.has_field("currency"):
# 				doc.currency = currency
# 			doc.insert()
# 			doc.submit()
# 			created.append(doc.name)
# 		except Exception as exc:
# 			errors.append({"row": idx, "error": str(exc)})
#
# 	# remember the bank's end-of-day balances -> statement closing balance on any date
# 	balances = _statement_balances(bank_account)
# 	for row in parsed:
# 		if row["balance"] is not None:
# 			balances[row["date"]] = row["balance"]
# 	if any(r["balance"] is not None for r in parsed):
# 		_save_statement_balances(bank_account, balances)
#
# 	from_date = min((r["date"] for r in parsed), default=None)
# 	to_date = max((r["date"] for r in parsed), default=None)
# 	file_name = frappe.db.get_value("File", {"file_url": file_url}, "file_name")
# 	frappe.get_doc(
# 		{
# 			"doctype": "Comment",
# 			"comment_type": "Info",
# 			"reference_doctype": "Bank Account",
# 			"reference_name": bank_account,
# 			"content": json.dumps(
# 				{
# 					"rtt_import": 1,
# 					"file_url": file_url,
# 					"file_name": file_name,
# 					"created": len(created),
# 					"duplicates": sum(1 for r in parsed if r["duplicate"]),
# 					"errors": len(errors),
# 					"from_date": from_date,
# 					"to_date": to_date,
# 				}
# 			),
# 		}
# 	).insert(ignore_permissions=True)
# 	frappe.db.commit()
#
# 	auto = None
# 	if cint(auto_reconcile) and created and from_date:
# 		auto = auto_match(
# 			bank_account,
# 			from_date,
# 			to_date,
# 			names=created,
# 			threshold=threshold,
# 			include_transfers=include_transfers,
# 			invoice_payments=invoice_payments,
# 		)
# 	return {
# 		"created": len(created),
# 		"duplicates": sum(1 for r in parsed if r["duplicate"]),
# 		"skipped": skipped,
# 		"errors": errors[:50],
# 		"from_date": from_date,
# 		"to_date": to_date,
# 		"auto": auto,
# 	}
#
#
# @frappe.whitelist()
# def get_previous_imports(bank_account):
# 	core._check_perm("Bank Account")
# 	out = []
# 	for c in frappe.get_all(
# 		"Comment",
# 		filters={"reference_doctype": "Bank Account", "reference_name": bank_account, "comment_type": "Info", "content": ["like", '%"rtt_import"%']},
# 		fields=["content", "creation", "owner"],
# 		order_by="creation desc",
# 		limit_page_length=20,
# 	):
# 		try:
# 			data = json.loads(c.content)
# 		except Exception:
# 			continue
# 		data.update({"on": str(c.creation), "by": frappe.utils.get_fullname(c.owner)})
# 		out.append(data)
# 	return out
