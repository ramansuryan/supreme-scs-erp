SUPREME SCS ERP — TEST VERSION
==============================

1. Install Node.js (LTS version) from https://nodejs.org  — one time only.
2. Double-click  START-TEST-VERSION.bat
   (first time it downloads components for 1-2 minutes and creates sample data)
3. Your browser opens http://localhost:3000

Logins
  admin     / admin123   Administrator — sees everything
  ops.del   / demo123    Delhi operations user
  ops.mum   / demo123    Mumbai operations user
  accounts  / demo123    Accounts user

What the sample data contains
  - A completed Mumbai → Delhi trip, billed 68 days ago, part paid → shows as OVERDUE
  - A Delhi → Mumbai trip: received, delivered, one GR undelivered, bill paid
  - A Delhi → Bengaluru truck in transit, lorry hire advance not paid yet
  - Fresh bookings waiting for despatch at Delhi and Mumbai
  - An insurance-expiry alert on the dashboard
  - Books of account: opening capital and bank, petty cash at Delhi and Mumbai,
    approved branch expenses, salary and rent payments, all bills/receipts/lorry hire posted

Things to try
  - Book a GR (New Booking), then make a Manifest and Lorry Hire Challan
  - Switch branch (top bar) to BLR_DABASPET and receive the incoming truck under Arrival
  - Deliver with a Delivery Run Sheet, enter POD, Generate Bill, record a Money Receipt
  - Reports → Outstanding / Trip profitability → Download CSV
  - Books of account → Trial balance, Profit & loss (branch-wise), Balance sheet, GST
  - Expenses & petty cash: one expense is waiting for approval; approve it as admin
  - Lorry Hire → Freight Payment Advice: one FPA (with a ₹750 shortage deduction) waits for
    approval; approve it, download the bank advice, then record the payment
  - GST: returns calendar, GSTR-1 and GSTR-3B for 3 GSTINs (Delhi, Maharashtra, Gujarat), state-wise
  - GSTR-2B reconciliation: Delhi, last month - 1 invoice matched, 2 on the portal but not booked
    (try 'Book bill now' after switching the branch to CORPORATE OFFICE or DEL_ALIPUR)
  - GSTR-3B → Knock off GST paid on the portal: enter the portal's figures and post
  - TDS: dashboard, register, head-wise, Form 140 data, challans (December TDS is still to deposit)
  - Masters → Tariffs / contracts: BHARAT ELECTRICALS has a contract (Mumbai → Delhi 9.50/kg,
    Mumbai → Ahmedabad 6/kg, 32FT MXL full load 68,000). Switch to MUM_BHIWANDI and book a TBB GR
    for them to Delhi: the rate fills in by itself.
  - Accounts → Credit control: lower a customer's limit to 1,000 and try a booking. Log in as
    ops.del (demo123) to see it blocked; as admin you can override with a reason.
  - Accounts → Credit / Debit Notes: one approved credit note and one debit note. Raise another
    from any bill ("Raise credit note" on the bill page); GSTR-1 shows them in Table 9B.
  - Accounts → E-invoice: the ERP is connected to a SIMULATOR of the government portal (nothing is sent).
    Tick bills and press 'Generate IRN on portal'; open a bill to see the IRN, QR code, 'Fetch from portal' and
    'Cancel IRN'. IRNs from the simulator are marked 'test IRN'.
  - Operations → E-way bill Part B: e-way bills waiting for the vehicle; tick and update on the (simulated)
    portal. One e-way bill (300000000000) is set up as cancelled on the portal, to show a refusal. Create a
    manifest: 'Update Part B of the e-way bills on the portal' is ticked and runs on despatch.
  - Operations → E-way bills expiring: three e-way bills expire tonight (two on the road, one in a godown).
    Type a remark and press 'Extend all ticked' once. Before 4 PM they are queued and the ERP extends them
    itself at 4:05 PM (keep the test version running); after 4 PM they are extended at once.
  - Operations → Vehicle tracking (Simulator): one truck has been on the road from Delhi since this morning —
    open it for the map, trail, km run and km left. Start another from a manifest ('Track this vehicle'); use
    a mobile ending 0000 to see a driver refusing consent, or 1111 for a phone out of coverage. (Map tiles need
    internet.)
  - Admin → Government portals (API): the connection settings, API users per GSTIN, Test button, and the
    portal call log.
    the bill to see the IRN and QR code.
  - Admin → Roles & rights: untick a right for Operations and log in as ops.del to see the menu change.
  - Admin → Import data: download a template, fill a few rows, upload and check the preview.
    Option B imports the full history: GRs, bills, credit/debit notes, receipts, lorry hire with
    payments, vendor bills, cash/bank book entries and journals.
  - Expenses: every sample expense has a bill (PDF) attached — click the paperclip. Download the
    expense register 'Excel (links open documents)' and click a link in the Documents column;
    or 'Excel + documents (ZIP)' to get the bills with the Excel for offline use. Ledgers (cash book,
    bank book) and the day book have the same Excel download.
  - Books → Bank reconciliation: a sample HDFC statement is already uploaded and matched; the BRS
    shows 2 cheques not presented, 1 receipt not credited, bank charges and interest, difference 0.
    Books → UTR updation: filter Pending / Updated (updated rows are green). Two payments of
    today are pending — type them in (with the date they cleared
    the bank) and save. Log in as 'accounts' to see saved UTRs locked; as admin you can change
    one with a reason. A UTR already used on another entry is refused.
  - Warehouse → Warehouses & client space: Bhiwandi Warehouse (20,000 sq ft) shared by three clients.
    Warehouse → Warehouse cost allocation: rent divided by space, electricity by space with the vacant
    share kept, security by 50/30/20 %. Add an expense at MUM_BHIWANDI and pick the warehouse to divide it.
  - Warehouse → Agreements & renewals: the Bhiwandi leave & licence agreement expires in 45 days, so the
    yellow renewal banner shows on every page. Open it to see the attached PDF; press Renew to make the next
    one (rent goes up 5%). Bhiwandi also has a client storage agreement with Bharat Electricals.
    On the Bhiwandi page, 'Ledgers of this warehouse' shows the rent and security deposit ledgers; the
    deposit of 3,60,000 agrees with the agreement.
  - Books → Cost centres: Bhiwandi Warehouse (its own cost centre), Head office, Own fleet.
    Books → P&L by cost centre: income and expenses per cost centre; 'Not tagged' entries have a Tag link.
    Click Bhiwandi Warehouse for its P&L by client.
  - Books → Lorry hire → cost centres (set the dates to Sep–Dec): one challan is mapped from its dockets'
    bill; two wait for their dockets to be billed. Generate a bill for those dockets with a cost centre,
    then press 'Map ticked by their dockets'. Every mapping asks the month it belongs to.
  - Admin → Audit trail: every change with user, time and old → new values; 'Check integrity'
    verifies the log has not been tampered with. Each GR, bill, receipt and voucher has a History link.

Test data is kept in the "test-data" folder, separate from live data.
To start over with fresh sample data, run RESET-TEST-DATA.bat.
