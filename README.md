# SUPREME SCS PVT LTD — Logistics ERP

A web-based transport management and accounts system for a road-freight company. It covers the full trip from booking a consignment (GR/LR) to receiving payment for it, and runs on one Node.js server with a built-in SQLite database. You don't need to install or manage a separate database server.

## What it does

| Area | Features |
|---|---|
| **Operations** | GR booking with freight calculator (rate × charged weight, customer minimum, docket/loading/door-delivery charges, GST forward charge or RCM). E-way bill checks (required at ₹50,000+, 12 digits, expiry alerts). Edit/cancel before despatch. 3-copy GR print. |
| | Manifest (loading sheet) with multi-hop transit. Arrival with short/excess package recording. Delivery Run Sheet (DRS) and godown delivery (gate pass). POD entry with image/PDF upload. Full tracking timeline per GR. |
| | Public tracking page (`/track`) for customers. It shows status only, never amounts. |
| **Lorry hire** | Lorry Hire Challan (LHC) linked to a manifest, with TDS u/s 194C, detention, deductions, advance (ATH) and balance (BTH) payment vouchers. Balance is paid only after the vehicle arrives. Pending-payment list. |
| **Freight Payment Advice (FPA)** | Two tabs, as in GreenTrans: **Search** (FPAs by number, vendor, LHC type, status, date, UTR) and **Entry** (FPA date, **LHC type ADVANCE or BALANCE**, branch or ALL, vendor, period, vehicle → *Show LHC*; grid with LHC #, date, branch, to station, vehicle number, gross / charged weight, LHC amount and payable, search box, pages and Export to Excel). **Edit** (while waiting for approval) and **Cancel** (before payment) are only for administrators — the right *Edit or cancel a Freight Payment Advice* is not given to any other role by default. An **advance FPA** pays only the agreed advance, before the vehicle arrives, with no deductions. A **balance FPA** groups what is left on challans whose vehicle has arrived, with an option for "all PODs received". Per-challan deductions (shortage, damage, late delivery) need a reason, and TDS is reworked on the reduced amount. Flow: prepared (operations or accounts) → **approved** by someone else (deductions applied to the challans) → **paid** in one go with UTR, posting one bank voucher and marking every challan paid. A challan in an open FPA can't be paid or changed separately. Includes a bank advice CSV for net-banking upload and a printable advice. Cancelling reverses the deductions. |
| **Tariff / contract master** | Rate contracts per customer with validity dates. Lines are route-wise (from/to branch, or blank for "any"), on per-kg, per-package or per-vehicle (FTL, by vehicle type) basis, with minimum freight, docket charges and transit days. At booking the most specific line is picked and the freight is filled in automatically; the GR records the contract and the tariff freight, and the **Below-tariff bookings** report lists GRs booked under the contract rate. "Copy / revise" makes a new version from a date. |
| **Credit control** | Credit limit, credit days and an overdue-days rule per customer. A TBB booking is checked against limit (bills outstanding + unbilled GRs + this GR) and overdue bills, and the booking screen shows the position live. Over the limit, on hold or overdue → the booking is blocked; users with the *credit override* right can book with a reason, and every override is listed on the Credit control page. Customers can be put on hold with a reason. |
| **Credit & debit notes** | Credit notes against a bill (rate difference, discount, damage claim, GR cancelled after billing) with GST worked out from the bill; debit notes for detention or extra charges, creating a new receivable. Maker–checker: raised by one user, approved by another; approval reduces the bill balance (credit note) or raises a debit-note bill, and posts to the ledgers. Printed note with GST break-up. Shown in GSTR-1 Table 9B (CDNR, with CSV) and netted in GSTR-3B. |
| **E-invoice (IRN)** | Lists B2B bills, debit notes and credit notes with what is missing (PIN codes, address, GSTIN, number length). **Connected to the IRP through the government API:** tick documents and press *Generate IRN on portal*, or use the E-invoice panel on each bill / credit note to generate, fetch the IRN back from the portal, or **cancel it within 24 hours** with reason and remark. IRN, Ack No/date and the signed QR code are saved and printed on the bill. If the IRP answers "duplicate IRN" (e.g. the reply was lost on the way back), the existing IRN is fetched instead of failing; a cancelled IRN is never taken back. A bill with an IRN can't be cancelled until the IRN is cancelled. Without the API, the JSON download (schema 1.1) and the IRN import (Excel, CSV, JSON) still work. *Note: a GTA supplying road transport is exempt from e-invoicing (Notification 13/2020-CT); other supplies (e.g. warehousing) may need it — confirm with your GST adviser.* |
| **E-way bill Part B (API)** | Each time consignments move on a vehicle — **despatch on a manifest** or **delivery run sheet** — the ERP sends the vehicle to the e-way bill portal for every e-way bill on it (tick box on the manifest / DRS form, on by default). Sent: vehicle number, branch city and state as "from place", reason (first time, or transhipment when already moved once), the GR number and date as transport document. The new **validity is saved on the GR** (and shows in the e-way bill expiry alerts). **Operations → E-way bill Part B** lists everything pending or updated (green) with date, branch and search filters, problems shown before sending (wrong vehicle format, no state, validity over), and bulk update. On a GR: update by hand when the vehicle changes on the road (breakdown, with remark) and **Check on portal** (status, validity, last vehicle). An e-way bill already updated for that trip is never sent twice. Right: *e-way bill* (given to roles that do operations). |
| **E-way bill validity extension** | **Operations → E-way bills expiring** (also a dashboard alert "N e-way bills expire tonight — Extend"): every e-way bill of goods still with you that expires tonight, plus last night's (still extendable till 8 AM), and a *Tomorrow* tab. For each: the portal's extension window (**8 hours before to 8 hours after midnight of the validity date — about 4 PM to 8 AM**), whether the goods are **in a godown** (sent as "in transit — warehouse" from that branch) or **on the road** (sent as "in movement" with the last vehicle), the PIN code of the current place, and the **km left to the destination** (remembered per route once entered; validity is given at 200 km a day). Choose reason (natural calamity, law and order, transshipment, accident, others) and remark, then **one click — Extend all ticked**: those in the window are extended at once; those whose window hasn't opened yet are **queued and extended automatically at 4:05 PM** by the ERP (list of automatic extensions, can be cancelled; skipped if the goods were delivered meanwhile). The new validity is saved on the GR, with history on the GR page. *Re-check validity on portal* re-reads all of them. |
| **Vehicle tracking (SIM based)** | Tracks a lorry through the **driver's mobile number** — no GPS device or app. **Operations → Vehicle tracking**: start tracking from a manifest (*Track this vehicle* fills in vehicle, driver, mobile and route) or for any vehicle; the provider sends the driver the operator's consent SMS / call and tracking begins when the driver replies **Y**. Started and **stopped by staff** (with a reason); one active trip per mobile. While on, the ERP fetches the location every *N* minutes (setting; each request is usually charged by the provider) or receives it on its **webhook**. **Live board** with a map of all trucks; **trip page** with the trail on a map, every location with time and place, km run, approx. **km left and ETA** (needs the branch's latitude / longitude in Masters → Branches), *Locate now*. **Alerts** on the board and dashboard: no location for X hours (phone off / out of coverage), halted at one place for Y hours, consent not given. The last place and time also show on the **manifest**, the **GR** and the **public tracking page** (place and time only — never the driver's number). **Settings → Vehicle tracking** connects any REST provider without code: API address, key header, the consent / status / location / stop calls with placeholders (`{{mobile}}`, `{{name}}`…), the field names to read (e.g. `data.location.latitude`), and a webhook address for providers that push. *Simulator* mode moves a dummy truck for practice. Every provider call is logged. Right: *vehicle tracking*. |
| **Government portals (API)** | **Admin → Government portals (API)**: for e-invoice and e-way bill separately — mode **Off / Simulator / Sandbox / Production**, API address and paths, client id and secret, the portal's public key, extra headers for a GSP, and the API user and password **per GSTIN**, with a **Test** button. Works direct with NIC (if eligible) or through a GSP that passes the NIC API through. Implements the NIC security: RSA login with the portal public key, AES-256 session key, token kept and renewed by itself. Passwords, client secret and session keys are stored encrypted (key from `GOV_API_KEY` or `SESSION_SECRET`). **Portal call log**: every login and call with the data sent and the reply (never passwords or keys); cannot be changed or deleted. The **Simulator** behaves like the portals for practice; simulator / sandbox IRNs are flagged "test IRN" on screen and can be cleared in one click before going live. |
| **Import data** | Brings the old software's data across from Excel/CSV: branches, customers, vendors, vehicles, drivers, ledger opening balances, **customer opening bills** (bill-wise, so receipts can be adjusted), **tariffs**, **GR stock** (booked, not delivered) and **pending lorry hire** (unpaid balances). Each has a template; the upload is checked row by row and shown before anything is saved. Re-importing a master updates it rather than duplicating. |
| **Accounts** | Bill generation from unbilled TBB GRs (optionally only POD-received GRs). GST tax invoice print with CGST/SGST or IGST and SAC 996511. Due dates from customer credit days. Money receipts with TDS/deductions, auto-adjustment against the oldest bills, and on-account balance. Cancelling a receipt restores bill balances. |
| **Books of account** | Full double-entry accounting, so the ERP is your books. Bills, money receipts, lorry hire challans, advance/balance payments and cash (Paid / To-pay) GRs **post to the ledgers automatically**; cancelling a document reverses its entry. Manual payment, receipt, journal and contra vouchers (must balance; cash/bank rules enforced). Chart of accounts in Tally-style groups, customer/vendor ledgers created automatically, one cash book per branch. Ledger statements, cash and bank books and the day book, all with CSV export. Trial balance, **profit & loss (total and branch-wise)** and **balance sheet**. |
| **GST module** | Works per GSTIN: each branch takes its own GSTIN, or the company's. **Returns calendar** with GSTR-1 (11th) and GSTR-3B (20th) due dates, and filing status with ARN. **GSTR-1**: 4A B2B, 4B B2B reverse charge, 5 B2C large, 7 B2C others (state- and rate-wise), 8 nil/exempt, 12 HSN/SAC summary (996511, B2B/B2C), 13 documents issued. Each table has a CSV in the offline tool's columns. **GSTR-3B**: 3.1(a)–(e), 3.2 inter-state supplies to unregistered persons by state, 4 ITC (reverse charge and other, with ineligible ITC separate), 6.1 payment with automatic **ITC set-off** in the legal order (IGST first; CGST never against SGST). **Knock-off as per portal**: after paying on the GST portal, enter the portal's figures from table 6.1 (tax payable, paid through each credit, RCM cash, interest, late fee). The form starts with the ERP's own figures, and cash is worked out for you. The ERP posts the set-off journal and the cash payment, with undo. It then shows the **position in books**: output tax left or input credit gone negative means the books and the portal disagree, and the page says why. **GSTR-2B reconciliation**: upload the 2B Excel or JSON from the portal (or a CSV). Invoices are matched with booked bills on supplier GSTIN + invoice number, ignoring spaces, punctuation and case. Lists: matched; amount differs; **on portal but not booked** (with **Book bill now**, which creates the vendor and opens the bill pre-filled, or **Keep aside** with a reason); booked but not in 2B (supplier hasn't uploaded); RCM / ITC not available. **State-wise** report by place of supply and by registration. |
| **TDS module** | TDS heads under **section 393 of the Income-tax Act 2025** (old sections shown alongside), with payment codes, rates and thresholds that admins can edit: contractors (1023/1024), professional (1027) and technical fees (1026), director's fees, rent on machinery and on buildings, commission, interest and purchase of goods. The higher 20% rate applies automatically without PAN. Transporters with a declaration and PAN get no TDS on lorry hire. TDS is deducted automatically on lorry hire, and on expenses and vendor bills with threshold checks (single payment and yearly total). Pages: **dashboard** (month × head, deposit due dates, overdue alerts, threshold-crossed warnings), **register**, **head-wise report**, **Form 140 (earlier 26Q) quarterly deductee data** with CSV, **challans** (BSR, serial, interest estimate; posts payment and links deductions), and TDS deducted by customers (for 26AS). |
| **Expenses & petty cash** | Branches enter expenses and vendor bills, with GST treatment (input credit / not claimable / reverse charge, intra- or inter-state, supplier GSTIN) and TDS (head, automatic amount). They can be paid from cash or bank, or booked on credit to the party's ledger. They wait for approval. Accounts approve or reject. Only approved expenses are posted. Approval is blocked if petty cash is short, and nobody can approve their own entry. Petty cash is funded from the bank with one click (contra voucher). |
| **Cost centres** | **One cost centre per warehouse**, created and kept in step with the warehouse master. Add others too (head office, branch, own fleet, project), with categories and an "under" (parent) cost centre. **Every mapping asks the month it belongs to** (defaults to the entry's month). Reports run by that month, e.g. November rent paid in December counts in November, or by entry date to match the P&L. **Tagging:** an expense on the expense form; a bill's freight income on Generate Bill (the billed client is recorded); a manual voucher on the voucher form; any posted entry (lorry hire, cash GR, credit note…) from its voucher page. Inside a warehouse cost centre, an entry can be split among clients **by space occupied** or **by %** (see below). **P&L by cost centre** (Books): income and expense heads × cost centres with profit/loss for each. The *Not tagged* column and Total column make it agree with the profit & loss account. Untagged entries are listed with a *Tag* link. **Cost centre statement:** income, expenses and profit, then client-wise income, cost and net. For a warehouse: warehouse cost and each client's share, with space occupied, head-wise totals and every entry. Excel, or Excel with documents. |
| **Lorry hire → cost centres** | Built for one bill covering many dockets carried by many trucks. Each lorry hire challan **follows its dockets**: the cost centre of each docket's bill (or of a paid/to-pay GR), split by **charged weight** across cost centres and clients when one truck carried several. **Books → Lorry hire → cost centres** lists the challans of a month, branch, lorry owner, client or bill, with the suggested split. Tick them, give the month, and press **Map ticked by their dockets** to map them all at once. Challans whose dockets aren't billed yet are listed with the docket numbers. They can be put straight into a chosen cost centre (optionally divided among the dockets' clients). From a bill: **Map lorry hire of these dockets**. Each LHC page shows its mapping. |
| **Warehouse cost allocation** | **Warehouses & client space:** each warehouse with its total area (sq ft, sq m or pallets) and the space each client occupies **from a date**. When a client's area changes, the old entry closes the day before; vacating ends it; the ERP refuses more space than the warehouse has. The occupancy bar shows each client's share and the vacant area. **Dividing a cost:** on the expense form choose the warehouse and **by space occupied** (worked out from the space on the expense date, so a client who joined later isn't charged for earlier months), **by space with the vacant share kept as company cost**, or **by % entered for that voucher** (must total 100; a "company" share is allowed). Manual payment or journal vouchers can be divided the same way from the voucher page, and any split can be changed later. **Report (Warehouse → Warehouse cost allocation):** client × expense head, client total, income tagged to the warehouse for that client, and income less warehouse cost. Also lists warehouse-branch expenses not yet divided, plus every entry with its %. Exports to Excel, with document links or as a ZIP. |
| **UTR updation** | Books → UTR updation lists every bank entry: FPAs, vendor bills/expenses paid by bank, lorry hire advance/balance, money receipts, TDS/GST payments and manual bank vouchers. By default it shows those **without a UTR / cheque number**, filtered by bank, type, direction and dates. Type UTRs straight into the list and save them all at once, or upload the bank's bulk-payment report (document number + UTR). Each UTR is also written onto its FPA, expense, receipt or lorry payment. The expense form has a UTR field too. **One UTR, one entry:** a UTR / cheque number can't be used on two entries in any bank. It's checked in UTR updation, the bulk file, money receipts, lorry hire payments, FPA payment, expenses, manual bank vouchers, petty-cash funding and imports. Spaces, `-` and `/` are ignored, so `UTR7 7001` = `UTR77001`. The database also has a unique rule on it. **Locked once saved:** only users with the *Change or remove a UTR* right (administrators by default) can change or remove a saved UTR. A reason is required, and it goes into the audit trail. A bulk file never overwrites a saved UTR. **Pending / Updated:** a status filter (with counts) shows entries still without a UTR (the default) or those already updated. Updated entries show **green** with a tick. **Without bank statements:** fill *Cleared in bank on* next to each UTR, which marks the entry cleared so the BRS stays up to date. |
| **Bank reconciliation (BRS)** | Upload the statement from net banking (Excel or CSV; HDFC, ICICI, SBI, Axis and Kotak layouts are recognised). Lines already uploaded are skipped. Matching is automatic: first on UTR / cheque number, then on the same amount within 10 days when only one entry fits; **missing UTRs are filled in from the statement**. What's left shows side by side for manual matching (one bank line to one or several entries). A bank-only line (charges, interest, a direct credit) can become an entry with one click. An entry can be marked cleared without a statement. Cheques uncleared at go-live can be entered as opening items. The **BRS as on any date** shows the book balance, cheques not presented, receipts not credited, bank-only credits and debits, the worked-out bank balance against the statement, and the difference. It prints and exports to Excel. **Filters** on the reconcile page, BRS statement and UTR updation: bank account (shown with account number), branch, vendor / customer, and a search by narration, UTR, document number or amount. With a filter, the BRS lists only the matching items with their filtered amounts, while the balances stay account-wide so the statement still agrees. A vendor filter on the bank side picks statement lines whose narration carries the vendor's name. Bank ledgers hold account number, IFSC and bank branch. The bank list can be searched by account number, and a statement belonging to another account number is refused. |
| **Duplicate controls** | **Vendor invoices:** the same vendor's invoice number can be entered only once per financial year. The check ignores spaces, `-`, `/`, `.` and capital letters, so `MT-0091`, `mt/0091` and `MT 0091` count as one number. It recognises the vendor by vendor code, by supplier GSTIN or by payee name, so the bill is caught however it was typed. A vendor bill must carry its invoice number. A rejected or reversed entry frees the number. **Lorry hire:** each challan takes **one advance** (up to the agreed amount) and **one balance**, paid once and in full; a shortage goes in as a deduction first. An advance already paid in GreenTrans (opening import) counts. The FPA skips challans whose balance is paid. Both rules are also built into the database as unique indexes, so imports and any future screen are held to them too. |
| **Supporting documents** | Every expense and every cash/bank voucher carries its invoice, bill, receipt or bank advice (PDF, photo, Excel or Word; up to 10 files of 10 MB). Documents are compulsory for expenses by default (Company Settings). More can be added later; removing one needs a reason and only hides it — the file stays on the server and the audit trail records who and why. **Excel downloads** of the expense register, any ledger (including cash and bank books) and the day book have a *Documents* column with a link that opens the document (login required; it goes straight to the file after login). **Excel + documents (ZIP)** gives the same workbook with all the documents in a folder and relative links, for auditors working offline. |
| **Masters** | Branches, customers (rate/kg, minimum freight, credit days/limit, PIN), vendors (PAN, bank, TDS %), vehicles (document expiry dates), drivers (licence expiry). |
| **User rights** | Menu-wise rights in 9 groups (operations, lorry hire, billing & receipts, credit control, books, GST & TDS, masters, reports, administration), including separate rights for cancelling, approving and overriding. Five built-in roles can be changed and new roles added under **Admin → Roles & rights**; changes apply at once. |
| **Reports** | GR register, branch stock, received-not-delivered, despatch register, pending POD, branch-wise and customer-wise sales, unbilled GRs, outstanding with ageing (not due / 1-30 / 31-60 / 61-90 / 90+), bill register, MR register, lorry hire register, TDS on lorry hire, and trip profitability (freight vs lorry cost). **All reports export to CSV for Excel.** |
| **Warehouse master: agreements & ledgers** | **Agreements are confidential:** only users whose role has the **Agreements** right (Administrator by default; no other role has it until the administrator ticks it in Users & Roles) can see the agreements, their documents, the renewal alerts, the lease column, the deposit-as-per-agreement check and the agreement entries in the audit trail. Others with warehouse, accounts, masters or audit rights see the warehouse, its space and its ledgers, but nothing of the agreements, and a direct link or document link is refused. Every opening of an agreement or its document is logged with user and time (Audit trail → Logins & activity). Each warehouse keeps its **agreements** (lease, leave & licence, client storage/service, maintenance, security, other): party (landlord/contractor or client), number, start and **expiry date**, rent per month, escalation % and period, security deposit, lock-in, notice period, area and remarks, with the **signed agreement and other documents attached**. **Renewal alerts:** every agreement has an "alert … days before" (default 60). When it is due or expired it shows in a banner on every page for warehouse/accounts/masters users, on the dashboard, in the warehouse list and in **Warehouse → Agreements & renewals**, with days left. **Renew** opens a new agreement pre-filled from the old one (start = day after expiry, rent escalated), and the old one is marked *Renewed*; **Close** (reason required) stops the alerts. **Ledgers of the warehouse:** attach the rent, security deposit, maintenance, electricity or other ledgers, or create "Rent — <warehouse>" (Direct Expenses) and "Security deposit — <warehouse>" (Deposits, asset) in one click; a ledger belongs to one warehouse only. The page shows each ledger's balance and checks **security deposit as per agreements vs as per books**. Expenses booked to a warehouse's ledger go to its cost centre automatically (rent divided among clients by space). |
| **Dashboard** | Today/month bookings, stock awaiting despatch, incoming vehicles, godown stock, pending POD, unbilled GRs, outstanding/overdue, lorry hire payable, 14-day trend, top customers, and expiry alerts for e-way bills, insurance, fitness, permits and licences. |
| **Audit trail (edit log)** | Meets Rule 3(1) of the Companies (Accounts) Rules, 2014 (edit log of each change, with date, that cannot be disabled) and the ICAI implementation guide. See *Audit trail* below. |
| **Control** | Role-based access, branch-scoped data for operations users, document numbering per branch and financial year (`GRDEL/2627/00001`; GRs, bills and notes stay within GST's 16 characters), an audit log of every change, login throttling, CSRF protection and secure sessions. |

### Roles (default rights — change them under Admin → Roles & rights)

| Role | Can use |
|---|---|
| Administrator | Everything, including users and company settings |
| Manager | All modules including books of account, all branches (not users/settings) |
| Operations | Booking, manifest, arrival, DRS, POD, LHC creation, vehicles/drivers/customers, reports, entering branch expenses. **Own branch only.** |
| Accounts | Billing, money receipts, LHC payments, books of account, expense approval, customer/vendor masters, reports. All branches. |
| View only | Reports |

### How a consignment flows

```
Book GR (origin) → Manifest + LHC → [Advance paid] → Arrival at hub/destination
   → (transit? manifest again) → DRS or godown delivery → POD → Bill → Money receipt
                                     └→ [Balance paid to lorry owner after arrival]
```

## Running it

Requirements: **Node.js 18 or newer** (Node 22 LTS recommended).

```bash
npm install
cp .env.example .env        # then edit SESSION_SECRET and ADMIN_PASSWORD
npm start                   # http://localhost:3000
```

Log in as `admin` with the password from `ADMIN_PASSWORD` (or `admin123` if you didn't set one). You'll be asked to change it at first login.

**To try it with sample data first:** run `npm run seed:demo` before `npm start`. This adds 6 branches, 3 customers, 2 vendors, 3 vehicles, 2 drivers and the demo users `ops.del`, `ops.mum` and `accounts` (password `demo123`). Don't run it on your live database.

### First-time setup checklist

1. **Admin → Company Settings:** enter the GSTIN, PAN, address, PIN, bank details and terms. These print on GRs, bills and LHCs.
2. **Masters → Branches:** add your branches. The short **Code** (2–5 letters, e.g. `DEL`, `MUM`) appears in every document number, so choose it carefully.
3. Add customers, vendors, vehicles and drivers — or import them (next section).
4. **Admin → Roles & rights:** adjust what each role can do. **Admin → Users:** create a login for each person, with a role and branch.

### Moving across from GreenTrans (Admin → Import data)

Export each list from GreenTrans to Excel, copy the columns into the matching template, and upload in this order — later files refer to codes from earlier ones:

1. Branches → 2. Customers → 3. Vendors → 4. Vehicles → 5. Drivers
6. **Ledger opening balances** (cash, bank, capital, loans, assets, GST/TDS payable). Not customers or lorry owners if you use 7 and 10.
7. **Customer opening bills** — every unpaid bill with the amount received so far. Each adds to the customer's opening balance and can be adjusted in money receipts bill-wise. They do not appear in GSTR-1.
8. **Tariffs** — one row per rate line; rows with the same contract number form one contract.
9. **GR stock** — consignments booked but not delivered, with the branch where they are lying. Paid GRs are treated as collected already; to-pay GRs post when delivered; TBB GRs are billed here unless you give the old bill number.
10. **Pending lorry hire** — only the unpaid balance, which becomes the lorry owner's opening credit. No TDS is deducted again.

**Full history instead (Option B).** To have the whole year in the ERP (all reports, GSTR-1/3B, TDS, ledgers from 1 April), set the ledger openings as on 1 April, bring what was open on 1 April through files 7, 9 and 10 above, then import every transaction dated from 1 April, in this order:

11. **GRs — all**, with status, delivery date and POD. Paid and to-pay GRs post to branch cash as the ERP would.
12. **Bills — all**, each with its GR numbers (or with taxable value and GST if GRs aren't imported). Posted and included in GSTR-1.
13. **Credit and debit notes** — against their bills; in GSTR-1 Table 9B.
14. **Money receipts** — adjusted against the bills named (`BILL NO: amount; …`) or the oldest unpaid bills.
15. **Lorry hire challans — all**, with TDS and the advance and balance payments.
16. **Vendor bills and expenses** — with GST (ITC / not claimable / RCM) and TDS, paid in cash/bank or on credit.
17. **Cash book and bank book entries** — everything else (vendor payments, loans, withdrawals, salaries…). Import this last: entries already in the books through receipts, lorry hire payments, vendor bills or cash GRs are recognised (same date, amount and cash/bank ledger) and marked so they aren't counted twice.
18. **Journal vouchers** — multi-line, must balance.

### GreenTrans GR Register (upload as exported, accounts on hold)

Admin → Import data → **From GreenTrans reports**. Upload GreenTrans's *GR Register* Excel (`GrRegister….xlsx`) exactly as downloaded — no template. The preview lists what will happen (GRs, manifests, challans, new branches / billing parties / lorry owners, warnings) before **Import now**.

| GreenTrans columns | Goes to |
|---|---|
| grno, grdt, enteredon, origin / collectionbranch, destination, pickuppoint, deliverypoint, grtype, billto + customergstno, cngr / cnge + GSTINs, goods, packing, packages, weights, loadtype, invoice(s), goods value, e-way bill(s), rate, freight, other, total, dlvtype | GR (destination city kept as *destination station*; the GreenTrans code after a party name, like `-0000000135`, is dropped; FOC GRs come in at zero) |
| manifestno / dt / time / from / to, vehicleno, pckgsdispatched, manifestarrivedon / time | Line-haul manifest (arrived if GreenTrans has the arrival, or every GR on it was delivered or sent out for delivery) |
| lhcno, vendorname, lhcamt, lorryhireadvance, lorryhiretdsamount, lorryhirebalance | Lorry hire challan (hire, TDS, net, advance) |
| doordeliverymanifest…, doordeliveryvehicleno, DRSVendorName, doordeliverylhcno, doordeliverylorryhire / advance / balance / advance paid | Door-delivery run (DRS) and its vehicle hire challan (one challan can cover many runs) |
| deliverystatus, deliverydate / time, instockpckgs, podimagestatus | GR status exactly as GreenTrans: delivered; on an open DRS = out for delivery; on a manifest not arrived = in transit; undelivered with its reason |
| PodImagePath, OtherDocImagePath | List of scans per GR (files are on GreenTrans's server — attach them when downloaded) |
| billstatus, bookingbillno / dt / submission / amount, recdamount, rebateamount, mrno, mrdt | GreenTrans bill and money-receipt reference on the GR (a GR on 2–3 bills keeps all numbers) |
| sno, dnnumber, freighton, manifesttransittime, deliverytime1 | Not needed (serial / empty / calculated) |

**Accounts on hold.** Every GR and challan from this file is marked *accounts on hold*: no voucher, TDS entry, bill or GSTR line is made, they don't appear in billing, FPA or pending lorry-hire payments, and a held challan can't be paid. The import page shows the count and hire total on hold. Releasing them to accounts is a separate step, done only when asked.

**Uploading again.** A later or fuller register updates the GRs already brought in (delivery, arrival, bills); status only moves forward and nothing is duplicated. A GR number typed in the ERP itself is never overwritten. Branches are matched by name or code, so rename existing ERP branches to the GreenTrans names (e.g. `AMD_KHEDA`) before the first upload if they already exist under another name.

New ledgers (expense heads, loans, assets) are created during the cash book, journal and vendor bill imports when you give their group. After importing, compare the trial balance and the cash and bank book closing balances with GreenTrans for the same date.

Every upload shows a preview with problems marked per row; nothing is saved until you press **Import now**. Back up the `data` folder before you start, and check the trial balance afterwards (opening Dr = opening Cr).

### Going live with accounts (opening balances)

On your go-live date, enter the closing balances from your old books as **opening balances**. Go to **Books of account → Ledgers**, edit each ledger and enter the amount with Dr or Cr:
- Capital, loans, bank and cash balances, fixed assets, GST/TDS payable.
- Each customer's outstanding (Dr) and each lorry owner's payable (Cr). Their ledgers already exist.
- Rename "Main Bank Account" to your bank's name, and add other bank accounts as new ledgers of type Bank.

The trial balance warns you if the total of the Dr openings doesn't equal the total of the Cr openings. It is easier to bring customer bills and lorry hire balances in through **Import data** (bill-wise). New bills raised in the ERP then post automatically.

How automatic entries are made:

| Document | Entry |
|---|---|
| Bill | Dr customer · Cr Freight Income, Cr Output CGST+SGST (same state) or IGST |
| Paid GR (at booking) / To-pay GR (at delivery) | Dr branch cash · Cr Freight Income + GST |
| Money receipt | Dr bank/cash, Dr TDS Receivable, Dr Claims (deductions) · Cr customer |
| Lorry hire challan | Dr Lorry Hire Charges (hire + loading + other + detention − deductions) · Cr TDS Payable 194C, Cr lorry owner |
| Advance / balance payment | Dr lorry owner · Cr bank/cash |
| Approved expense | Dr expense head (+ Input GST) · Cr branch cash or bank |
| Approved credit note | Dr Freight Income (or Claims) + Output GST · Cr customer |
| Approved debit note | Dr customer · Cr Freight Income + Output GST (like a bill) |

Upgrading from the version without accounts posts all existing bills, receipts, challans and payments automatically on first start.

### Deploying on a server

A cloud server (AWS Lightsail / EC2 Mumbai, Azure, DigitalOcean Bangalore, E2E, any Ubuntu 22.04/24.04 VPS) with **2 vCPU, 4 GB RAM, 40 GB disk** and a **fixed public IP** is plenty. Point a sub-domain (e.g. `erp.supremescs.com`) at that IP.

### Collaborating and automatic deployment

Use GitHub pull requests instead of giving everyone VPS access:

1. Add collaborators under **GitHub → Repository → Settings → Collaborators**.
2. Protect `master`: require a pull request, one approval, and passing **CI** checks.
3. Contributors create `feature/<name>` branches, run `npm test`, open a pull request, and merge only after approval.
4. Add these repository secrets under **Settings → Secrets and variables → Actions**:
   - `VPS_HOST`: public VPS IP or host name
   - `VPS_USER`: deployment SSH user (normally `root`)
   - `VPS_SSH_KEY`: private SSH key for a dedicated deploy account
5. Create a GitHub **production** environment for manual deployment approval if desired.

After a successful `master` CI run, the `Deploy master to Hostinger VPS` workflow creates an on-server database backup, pulls the exact approved commit, rebuilds Docker, restarts the ERP, and checks `https://supremeerp.tech/login`. Any contributor can prepare or review code, but only the approved `master` branch and the production environment can deploy.

**Option A — Docker (recommended)**

```bash
sudo apt update && sudo apt install -y docker.io docker-compose-v2 nginx certbot python3-certbot-nginx
unzip supreme-scs-erp.zip && cd supreme-erp
cat > .env <<EOT
SESSION_SECRET=$(openssl rand -hex 32)
GOV_API_KEY=$(openssl rand -hex 32)
ADMIN_PASSWORD=ChangeThisNow
COOKIE_SECURE=true
EOT
chmod 600 .env
sudo docker compose up -d --build
```

The data (database, attachments, backups) stays in the `erp-data` Docker volume. **Keep a copy of `.env`**: without `GOV_API_KEY` the saved portal passwords can't be read.

**Option B — Node with PM2**

```bash
# Node 22 from nodesource, then:
npm ci --omit=dev
npm install -g pm2
pm2 start src/server.js --name supreme-erp   # reads .env in this folder
pm2 save && pm2 startup
```

**Then, in both cases — HTTPS with Nginx** (`/etc/nginx/sites-available/erp`, then `sudo certbot --nginx -d erp.supremescs.com`):

```nginx
server {
  server_name erp.supremescs.com;
  client_max_body_size 25m;   # Excel imports up to 20 MB, invoice attachments
  location / { proxy_pass http://127.0.0.1:3000; proxy_set_header Host $host;
               proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; proxy_set_header X-Forwarded-Proto $scheme;
               proxy_read_timeout 300s; }   # bulk IRN / Part B runs call the portal one by one
}
```

**Before users log in:** firewall open only 22, 80, 443 (`sudo ufw allow OpenSSH && sudo ufw allow 'Nginx Full' && sudo ufw enable`); change the admin password; copy the database **off the server** every day (the ERP's own backups sit on the same disk) — e.g. a nightly `docker cp` / `rsync` to S3 or another machine, and test a restore once.

**Moving the test data or an existing installation:** copy the whole data folder (`data/` or the volume) to the new server while the old one is stopped.

**Government portals and tracking on the server:** give the server's fixed IP to NIC / your GSP for whitelisting; outgoing HTTPS must be open. The SIM-tracking webhook address shown in Settings → Vehicle tracking becomes `https://erp.supremescs.com/tracking/hook/…` — give that to the provider.

### Login security: approved computers, lock-out, inactivity

**Admin → Devices & login security.**
- **Approved computers only** — company-wide on/off, and per user (*Users → the user*: as the company setting / only approved computers / any computer or phone). A website cannot read a computer's hardware number, so each browser on each computer gets its own secret key (a cookie, 10 years) the first time someone logs in. From an unapproved computer the user sees a reference such as **D-7** and the request appears for the admin (and on the dashboard); the admin names the computer ("Mumbai billing desk") and approves it for that user or for everyone using it. **Block** logs out whoever is on it at their next click. Clearing the browser's cookies or using another browser counts as a new computer. Switching the company rule on approves the admin's current computer automatically.
- **Lock-out**: after 5 wrong passwords (setting) the login is locked for 15 minutes (setting), even with the right password; the admin can unlock from Users. Every attempt is logged with IP and computer.
- **Inactivity**: logged out after 30 minutes without activity (setting).
- **Locked out yourself?** On the server: `node scripts/security-reset.js <username>` (Docker: `docker compose exec erp node scripts/security-reset.js admin`) lets that user log in from any computer and clears the lock.

### OTP at login (SMS and email)

Admin → **OTP at login** (`/users/otp`). With "Ask for a code at every login" on, a correct password is not enough: the ERP sends a one-time code to the user's mobile (SMS) or email and the user types it in. If both are on file, the user can switch between them on the code screen; the last one used is offered first.

- **Rules:** digits (6), validity (5 minutes), wrong tries (5 — after that the attempt ends and counts as one wrong password towards the lock-out), resend spacing (30 s), at most 5 codes in 15 minutes. Codes are stored only as salted hashes.
- **Per user:** on each user, "Code (OTP) at login" = as company setting / always / never. Users need a 10-digit mobile or an email; the settings page lists anyone who cannot receive a code.
- **SMS:** choose MSG91 (OTP API: auth key + DLT template ID) or Textlocal (API key + sender ID + message), or any other Indian gateway as "custom" (address, headers, body with `{{mobile91}}`, `{{otp}}`, `{{message}}`, `{{key}}` placeholders, and the reply field that means success). In India the sender ID and the message text must be registered on DLT and the message must match the approved template word for word. Keys are stored encrypted.
- **Email:** the company mailbox over SMTP (Office 365: `smtp.office365.com`, 587; Gmail / Google Workspace: `smtp.gmail.com`, 587 with an app password).
- **Send a test code to yourself** checks the gateway or mailbox before switching OTP on. Every code is listed under "Recent codes", with sending errors.
- **Practice mode** shows the code on the login screen and sends nothing — only for trying it out.
- Users already logged in are not logged out when OTP is switched on; it applies from their next login.
- **Locked out** (gateway down, admin without mobile): on the server run `node scripts/security-reset.js <username>` (Docker: `docker compose exec erp node scripts/security-reset.js <username>`). It turns OTP and the computer rule off for that user and unlocks them.

## Screen and report access log

**Admin → Screen & report access** (also a button on the Audit trail; needs the *audit* right). Every screen and report a user opens is recorded with **date and time, user, branch, IP address and computer (D-n)**, and for reports the **filters used** (dates, branch, customer, month). Every **Excel / CSV download** (with its file name), every **attached document opened** and every **print** is recorded too, and pages a user **tried without access** show in red. Time spent on a screen is worked out from when the same login opened the next one. A per-user summary (screens, reports, files, first and last time, most opened), filters by user, date, kind and name, and an Excel (CSV) export. The log cannot be changed or deleted; views of confidential agreements are hidden from users without the Agreements right. Size: roughly 200 bytes a page, so 50 busy users add about 1–2 GB a year.

### Connecting to the e-invoice and e-way bill portals

1. **Decide how you connect.** *Direct* access to NIC's IRP is offered only to taxpayers with turnover of ₹100 crore or more; other IRPs (e.g. Clear IRP) allow direct integration for all e-invoicing taxpayers. Otherwise connect **through a GSP**: the GSP gives you an API address, client id / secret and sometimes extra headers, and passes the NIC API through. Enter those on the settings page.
2. **Practise:** set both to *Simulator* — every button works and nothing is sent.
3. **Sandbox:** register on the e-invoice sandbox (einv-apisandbox.nic.in → Login → Register) and the e-way bill API sandbox; download the **public key** from the credentials page; create the API user for each GSTIN. Set *Sandbox*, upload the key, save the users and press **Test**. Generate a few IRNs and Part B updates. Then **Clear test IRNs**.
4. **Production:** complete the API registration on the e-invoice portal and on the e-way bill portal (Registration → for API, or for GSP), have your **server's fixed public IP address whitelisted** (direct access), enter the production address, client id / secret, production public key and the production API users, and set *Production*.
5. **Part B as transporter:** the portal accepts the update only from the e-way bill's generator, or from the transporter it is assigned to — ask consignors to put your GSTIN / transporter id in Part A.
6. Put `GOV_API_KEY` (64 hex characters: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`) in `.env` **before** saving real passwords, and keep it: the saved passwords can't be read without it. The server needs outgoing HTTPS to the portal.

### Audit trail (Rule 3(1), Companies (Accounts) Rules)

- **What is recorded:** every addition, change and deletion in every table: GRs, manifests, DRS, bills, receipts and their adjustments, notes, lorry hire and payments, FPAs, vouchers and each voucher line, expenses, GST and TDS records, masters, users, roles and company settings. For each: date and time in IST (to the millisecond), user ID, IP address, the screen/action used, the document number, and the **old and new value of every field**. Imports, automatic postings and system jobs are logged too (as the user who ran them, or SYSTEM). Passwords are logged only as "changed", never the value.
- **Cannot be switched off:** there is no setting for it. It works through database triggers that the ERP re-creates at every start, so no screen or code path can skip it. A change made to the database with an outside SQLite tool is refused, because the triggers need the ERP's own functions.
- **Cannot be altered:** log entries can't be edited or deleted. Each entry carries a SHA-256 hash of the one before it. **Admin → Audit trail → Check integrity** recomputes the whole chain. It reports any altered or removed entry, any table no longer being logged, and whether the protection is in place. Note the latest hash shown there at each period end.
- **Viewing:** Admin → Audit trail (right: *View the audit trail*), filtered by date, user, record type, change type or document number. Every GR, bill, receipt, LHC, note, FPA and voucher page has a **History** link. The CSV export lists one row per changed field for the auditor. *Logins & activity* lists logins and business actions.
- **Retention:** nothing is ever purged, so the log stays in the database for at least the 8 years the rules require. It is included in every backup.
- **Daily backup (Rule 3(5)):** the ERP writes one backup a day to `data/backups` (or `BACKUP_DIR`). It keeps the last 30 days plus the first backup of each month for 8 years. Copy that folder to another disk or location regularly. The server and its backups must be in India.
- **What the software cannot prevent:** someone with access to the server's files could replace the whole database with an older copy. Limit server access, keep the daily backups off the server, and keep the period-end hashes.

### Upgrading an existing installation: duplicate controls and UTRs

If two entries already share a UTR from before this version, the UTR updation page lists them. An administrator corrects one of them, with a reason. The database rule for unique UTRs switches on at the next restart.

### Duplicate controls

At start-up the ERP adds the database rules for unique vendor invoices and one advance/balance per challan. If your data already breaks a rule (for example, two advance payments on one challan entered before this version), the ERP keeps checking in the screens. It doesn't add that database rule until the extra entries are fixed, and it names them at the top of the Expenses page. Reject or reverse the extra entries, then restart the ERP.

### Document links in Excel

The links in downloaded Excel files point to the address the ERP was opened at (e.g. `http://192.168.1.10:3000`). If people open the Excel from elsewhere (another office over VPN or the internet), set `APP_URL` in `.env` to the address they use, e.g. `APP_URL=https://erp.supremescs.in`. Uploaded documents are kept in `data/uploads/docs`. They are part of the `data` folder, so back up the whole folder (the daily automatic backup covers the database only).

### Backups

Everything lives in `DATA_DIR`: `erp.db` plus `uploads/pod/`. Run

```bash
npm run backup              # writes data/backups/erp-YYYY-MM-DD-HH-MM-SS.db, keeps the last 30
```

Schedule it daily with cron, e.g. `0 2 * * * cd /path/to/app && npm run backup`. Also copy the backups and the `uploads` folder off the server, for example with rclone to Google Drive or S3.

## Tests

```bash
npm test
```

This runs 263 end-to-end checks against a fresh temporary database. They cover login, password change, CSRF protection, masters validation, GR booking and GST maths, manifest and LHC, advance/balance rules, arrival with shortage, DRS, POD upload, billing, receipts and cancellations, all reports and CSV, public tracking, and role/branch restrictions. They also check the accounts: the trial balance stays balanced, the ledger figures are right for customers, lorry owners, TDS, GST and bank, voucher rules are enforced, and expense approval works with petty cash. They also test GST (GSTR-1 B2B figures, GSTR-3B reverse charge and ITC set-off, knock-off with portal figures, reading the portal's GSTR-2B Excel, 2B matching, booking from 2B, keep aside) and TDS (thresholds, challans, the Form 140 CSV). Further checks cover FPA, tariff matching, credit-limit blocking and override, changing role rights, credit/debit notes in the ledgers and GSTR-1, the e-invoice JSON and IRN import, and every import type (balances and full history) including error rows, duplicates and re-imports, and the audit trail (field-level logging with user and time, logs that can't be edited or deleted, changes from outside tools refused, tampering detected), and expense/voucher documents (compulsory attachment, access by branch, links in the expense register, ledger and day book Excel files, the offline ZIP, removal with reason), and the duplicate controls (vendor invoice entered twice in any form, one advance and one balance per challan, enforced also by the database), and UTR updation and BRS (UTR carried from documents, bulk UTR file, duplicate UTR refused, statement upload and re-upload, automatic matching by UTR and by amount with UTR fill-in, manual match, entry created from a bank line, unmatch, BRS agreeing to the statement, filters by bank account number, branch, vendor and amount, wrong-account statement refused, saved UTR locked for the accounts team, administrator change/removal with reason, the same UTR refused across entries and banks, clearing date set from the UTR screen), and warehouse cost allocation (client space over time, capacity check, split by space with and without the vacant share, split by % totalling 100, manual vouchers, the report adding up to every rupee), and cost centres (warehouse centre created automatically, other centres, freight bill income in a cost centre for a chosen month, lorry hire challans of one bill mapped in one go by their dockets, a mixed truck split by charged weight, reports by the month entries belong to, any posted entry tagged, P&L by cost centre agreeing exactly with the profit & loss), and warehouse agreements and ledgers (renewal alerts in the banner and dashboard, renewal with escalation, close with reason, rent and deposit ledgers created and attached, one warehouse per ledger, deposit as per agreement agreeing with the books, rent auto-tagged to the warehouse cost centre, agreements hidden from every user without the Agreements right, including in the audit trail, and every viewing logged), and the government portal APIs against a built-in simulator of the NIC e-invoice and e-way bill APIs (login with RSA and AES session key, wrong password, IRN generation with QR, expired session renewed, duplicate-IRN recovery, cancellation, cancelled IRN not reused, portal down, the call log, Part B on despatch, cancelled e-way bill reported, breakdown update, validity read back, rights, and validity extension: expiring list and window, km required, queued before 4 PM and extended automatically after, immediate extension, portal refusal, window closed), and SIM vehicle tracking (start from a manifest, mobile cleaning and one trip per mobile, consent, locations with km run / km left / ETA, background fetching, manifest / GR / public page, no-location and consent-refused alerts, stop and restart, a provider API configured on the settings page called over HTTP, webhook pushes, wrong key, rights), and login OTP (practice mode, wrong codes and tries, resend spacing, code by an SMS gateway and by email over SMTP, switching channel, gateway down, users with no mobile or email, per-user exception, the reset command), and the GreenTrans GR register import (the export read as it is, including its non-standard .xlsx; GRs on several rows grouped; conflicting rows refused; manifests, LHCs, DRS and door-delivery hire created; status kept as GreenTrans; nothing posted, billed or payable while on hold; a later register updating the same GRs).

## Project layout

```
src/server.js          app setup, security, routes
src/db.js              database schema
src/lib/helpers.js     numbering, FY, money, amount-in-words, roles, audit, CSV
src/routes/            one file per module (gr, manifest, drs, pod, lhc, billing, receipts, reports, masters, users…)
views/                 EJS pages (Bootstrap 5); */print.ejs are the printable documents
public/                CSS and the small front-end script
test/smoke.js          end-to-end test
```

## Things to check with your CA / adapt

- **GST:** GTA services are set up as 5% RCM (GST payable by consignor/consignee, none charged on the bill) or 12% / 18% forward charge, chosen per GR. Check that this matches how your GSTIN is registered.
- **TDS on lorry hire (194C):** the default rate comes from the vendor master. Set it to 0% for transporters who give a declaration of owning 10 or fewer goods carriages with their PAN. The system doesn't apply the ₹30,000 / ₹1,00,000 thresholds automatically.
- **GST rates:** since 22 Sep 2025 a GTA charges 5% (or the recipient pays 5% under reverse charge), or 18% with full ITC. The old 12% option is kept only for GRs dated before that. Outward reverse-charge supplies are shown in GSTR-1 (4B) and kept out of GSTR-3B table 3.1, following GSTN guidance. Confirm with your CA.
- **TDS law:** from 1 April 2026 TDS falls under the Income-tax Act 2025 (section 393) and the quarterly return is Form 140 (earlier 26Q). Rates and thresholds were largely carried over. The ERP prepares the deductee data and challan details, and the return itself is filed through the department's utility or your CA. Salary TDS (section 392) is not covered because payroll isn't included.
- **Year closing:** profit stays in the "Profit & loss account (accumulated)" line of the balance sheet. A year-end closing step that moves it to Reserves is not built yet; your CA can pass a journal for it.
- **Vehicle tracking and privacy:** track only the driver's mobile, only during the trip, with the driver's consent (the operator asks for it); stop tracking when the trip ends. Location data is personal data under the DPDP Act — tell drivers why it is collected and keep the trails only as long as needed. Map tiles come from OpenStreetMap by default (fine for light use; set `MAP_TILES` to your own or a paid tile server for heavy use).
- **Not included yet:** e-way bill generation (Part A) and consolidated e-way bills through the API, payroll/HR, fuel and vehicle maintenance, an SMS/WhatsApp notifications gateway, and a mobile app for drivers. The data model has room for these as next modules.
