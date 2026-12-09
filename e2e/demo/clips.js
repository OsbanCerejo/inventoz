"use strict";

// The guide's demo clips. Each one opens a screen, shows a title card, then acts out one job step by step with a
// caption for each step, and ends on the result. Captions use the same words as the guide and the screens. Each
// clip uses its own invented invoices and vendors from seed.js, so any clip can be recorded again on its own.

const { find } = require("./recorder");

const js = (s) => JSON.stringify(s);
const DRAWER = ".MuiDrawer-paper";
const LINE = (n) => `[aria-label="Invoice lines"] > [role=listitem]:nth-child(${n})`;
const inDrawer = (label) => find.text(label, { within: DRAWER });
const fieldInDrawer = (label) => find.field(label, { within: DRAWER });
const drawerSays = (text) => `!!document.querySelector('${DRAWER}') && document.querySelector('${DRAWER}').innerText.includes(${js(text)})`;
const drawerClosed = `!document.querySelector('${DRAWER}')`;
const pageSays = (text) => `document.body.innerText.includes(${js(text)})`;
const onInvoicePage = "/^\\/purchasing\\/invoices\\/\\d+$/.test(location.pathname)";

/** Types the start of the vendor's name into a vendor picker and picks it from the list. */
const pickVendor = async (r, field, name) => {
  await r.type(field, name.slice(0, 9));
  await r.wait(`!!(${find.option(name)})`, `vendor option ${name}`);
  await r.live(250);
  await r.click(find.option(name), { settle: 300 });
};

/** Puts an invented file into the open panel's file box, as if chosen in the file dialog. */
const chooseFile = async (r, name, content) => {
  await r.pretendClick(inDrawer("Choose file"));
  const ok = await r.page.evaluate(`(() => {
    const input = document.querySelector('${DRAWER} input[type=file]');
    if (!input) return false;
    const dt = new DataTransfer();
    dt.items.add(new File([${js(content)}], ${js(name)}, { type: 'application/pdf' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true; })()`);
  if (!ok) throw new Error("No file box in the open panel");
  await r.live(500);
};
const PDF = (title) => `%PDF-1.4\n% ${title}\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`;

const CLIPS = {
  "add-vendor": {
    guide: "Vendors › Add a vendor",
    run: async (r, { go }) => {
      await go("/purchasing/vendors", "Northwind Fragrance Supply");
      await r.title("Vendors", "Add a vendor", "Only the name is required. Terms, contacts and files can be added later.");
      await r.say('On the Vendors tab, click "New vendor".');
      await r.click(find.text("New vendor"), { until: drawerSays("Only the name is required") });
      await r.say("Type the vendor's name exactly as it appears on its invoices. It's the only box you must fill in.");
      await r.type(fieldInDrawer("Name"), "Seabright Beauty Wholesale");
      await r.say("Add anything else you know, such as the category and the email invoices come from.");
      await r.choose(fieldInDrawer("Category"), "Wholesaler");
      await r.type(fieldInDrawer("Invoice email"), "ap@seabright.example");
      await r.say('Click "Create vendor".');
      await r.click(inDrawer("Create vendor"), { until: "/^\\/purchasing\\/vendors\\/\\d+$/.test(location.pathname)", settle: 1000 });
      await r.done("The vendor's page opens with its own code. Terms, contacts and files are added from its tabs.");
    },
  },

  "vendor-terms": {
    guide: "Vendors › Record payment terms or a credit limit",
    run: async (r, { go, ids, addDays }) => {
      await go(`/purchasing/vendors/${ids.silverleaf}`, "Silverleaf Beauty Wholesale");
      await r.title("Vendors", "Record payment terms", "New invoices get their due dates from the vendor's terms, so record them first.");
      await r.say('Open the vendor and go to the "Terms and credit" tab.');
      await r.click(find.text("Terms and credit"), { until: pageSays("New agreement") });
      await r.say('Click "New agreement".');
      await r.click(find.text("New agreement"), { until: drawerSays("Save agreement") });
      await r.say('Choose the kind "Payment terms". "Starts on" is the first order date the terms apply to.');
      await r.choose(fieldInDrawer("Kind"), "Payment terms");
      await r.type(fieldInDrawer("Starts on"), addDays(-60));
      await r.say('Choose the terms, what the days are counted from, and how many days.');
      await r.choose(fieldInDrawer("Counted from"), "Invoice date");
      await r.type(fieldInDrawer("Days"), "45", { clear: true });
      await r.say('Check the summary line, for example "Net 45 from invoice date", then click "Save agreement".');
      await r.highlight(find.words("Will record:", { within: DRAWER }), 1400);
      await r.click(inDrawer("Save agreement"), { until: drawerClosed, settle: 900 });
      await r.done("The terms are in force. New invoices for this vendor get their due dates from them.");
    },
  },

  "vendor-contact-document": {
    guide: "Vendors › Add contacts and addresses / Upload a vendor document",
    run: async (r, { go, ids }) => {
      await go(`/purchasing/vendors/${ids.silverleaf}`, "Silverleaf Beauty Wholesale");
      await r.title("Vendors", "Add a contact and a document", "Contacts, addresses and files are kept on the vendor's own page.");
      await r.say('Go to the "Contacts" tab and click "Add contact".');
      await r.click(find.text("Contacts"), { until: pageSays("Add contact") });
      await r.click(find.text("Add contact"), { until: drawerSays("Primary contact for this vendor") });
      await r.say('Only "Name" is required. Add the email if you have it.');
      await r.type(fieldInDrawer("Name"), "Priya Nair");
      await r.type(fieldInDrawer("Email"), "priya@silverleaf.example");
      await r.say('Turn on "Primary contact for this vendor" for the main person, then click "Add contact".');
      await r.click(find.text("Primary contact for this vendor", { within: DRAWER, exact: false }), { settle: 300 });
      await r.click(inDrawer("Add contact"), { until: drawerClosed, settle: 800 });
      await r.say('For a W-9, contract or price list, go to "Documents" and click "Upload document".');
      await r.click(find.text("Documents"), { until: pageSays("Upload document") });
      await r.click(find.text("Upload document"), { until: drawerSays("Choose file") });
      await r.say('Click "Choose file" and pick the file.');
      await chooseFile(r, "Silverleaf W-9.pdf", PDF("Silverleaf W-9 (invented)"));
      await r.say('Choose the "Kind". It decides who can open the file: "Tax" is for W-9s and other tax forms.');
      await r.choose(fieldInDrawer("Kind"), "Tax");
      await r.say('Click "Upload".');
      await r.click(inDrawer("Upload"), { until: drawerClosed, settle: 900 });
      await r.done("The W-9 is filed on the vendor's page, and Priya is its primary contact.");
    },
  },

  "new-invoice": {
    guide: "Invoices › Enter a new invoice",
    run: async (r, { go, addDays }) => {
      await go("/purchasing/invoices", "NWF-1110");
      await r.title("Invoices", "Enter a new invoice", "Type it as printed. The due date comes from the vendor's payment terms.");
      await r.say('On the Invoices tab, click "New invoice".');
      await r.click(find.text("New invoice"), { until: drawerSays("Add invoice") });
      await r.say("Choose the vendor and type the invoice number exactly as printed.");
      await pickVendor(r, fieldInDrawer("Vendor"), "Northwind Fragrance Supply");
      await r.type(fieldInDrawer("Invoice number"), "NWF-1146");
      await r.say('Type "Invoice total (from the bill)": the total printed on the bill. It is what the invoice is for, even before the items are added.');
      await r.type(fieldInDrawer("Invoice total (from the bill)"), "834.00");
      await r.say('Set "Order date" to the invoice\'s date. Leave "Due date on the invoice" empty.');
      await r.type(fieldInDrawer("Order date"), addDays(-2));
      await r.say('Set "Shipment" to where the goods are now.');
      await r.choose(fieldInDrawer("Shipment"), "Shipped");
      await r.say('Under "Items", type each line\'s SKU, quantity and unit price. "Add line" adds another line.');
      await r.type(find.field("Line 1 SKU", { within: LINE(1) }), "MA-ROSE-100");
      await r.type(find.field("Quantity", { within: LINE(1) }), "12", { clear: true });
      await r.type(find.field("Unit price", { within: LINE(1) }), "42.00", { clear: true });
      await r.click(inDrawer("Add line"), { settle: 300 });
      await r.type(find.field("Line 2 SKU", { within: LINE(2) }), "MA-OUD-50");
      await r.type(find.field("Quantity", { within: LINE(2) }), "6", { clear: true });
      await r.type(find.field("Unit price", { within: LINE(2) }), "55.00", { clear: true });
      await r.say('Check that the items add up to the bill\'s total, then click "Add invoice".');
      await r.highlight(find.css("[data-testid=form-bill-compare]"), 1600);
      await r.click(inDrawer("Add invoice"), { until: onInvoicePage, settle: 1400 });
      await r.highlight(find.css('table[aria-label="Schedule"]'), 1600);
      await r.done("The invoice's page opens with its payment schedule already set up from the vendor's terms.");
    },
  },

  "due-date-question": {
    guide: "Invoices › When the printed due date differs from the vendor's terms",
    run: async (r, { go, addDays }) => {
      await go("/purchasing/invoices", "NWF-1110");
      await r.title("Invoices", "When the printed due date is different", "If the due date you type doesn't match the vendor's terms, Purchasing asks which one to use.");
      await r.say("Enter the invoice as usual. This time the vendor printed its own due date, so type it in.");
      await r.click(find.text("New invoice"), { until: drawerSays("Add invoice"), settle: 400 });
      await pickVendor(r, fieldInDrawer("Vendor"), "Blue Harbor Cosmetics");
      await r.type(fieldInDrawer("Invoice number"), "BHC-2270");
      await r.type(fieldInDrawer("Invoice total (from the bill)"), "140.00");
      await r.type(fieldInDrawer("Order date"), addDays(-1));
      await r.type(fieldInDrawer("Due date on the invoice"), addDays(29));
      await r.type(find.field("Line 1 SKU", { within: LINE(1) }), "VS-FIG-50");
      await r.type(find.field("Quantity", { within: LINE(1) }), "10", { clear: true });
      await r.type(find.field("Unit price", { within: LINE(1) }), "14.00", { clear: true });
      await r.say('Click "Add invoice".');
      await r.click(inDrawer("Add invoice"), { until: "!!document.querySelector('[data-testid=due-date-choice]')" });
      await r.say('Purchasing asks "Which due date should the payment schedule use?" and shows both dates. Nothing is saved yet.');
      await r.highlight(find.css("[data-testid=due-date-choice]"), 1800);
      await r.say('Choose "The due date on the invoice" if the vendor really printed a different date.');
      await r.click(find.text("The due date on the invoice", { within: DRAWER, exact: false }), { settle: 300 });
      await r.say('Click "Add invoice" again.');
      await r.click(inDrawer("Add invoice"), { until: onInvoicePage, settle: 1400 });
      await r.done("The payment schedule uses the date you chose.");
    },
  },

  "attach-invoice-file": {
    guide: "Invoices › Attach the invoice file",
    run: async (r, { go, ids }) => {
      await go(`/purchasing/invoices/${ids.attachFile}`, "Invoice GMD-341");
      await r.title("Invoices", "Attach the invoice file", "Keep the vendor's PDF with the invoice, so anyone can open it later.");
      await r.say('On the invoice\'s page, find the "Files" panel and click "Add file".');
      await r.click(find.text("Add file"), { until: drawerSays("Choose file") });
      await r.say('Choose the kind "Invoice file". Use "Payment proof" for proof of a payment.');
      await r.choose(fieldInDrawer("Kind"), "Invoice file");
      await r.say('Click "Choose file" and pick the PDF or picture.');
      await chooseFile(r, "GMD-341.pdf", PDF("Golden Mile invoice GMD-341 (invented)"));
      await r.say('Click "Add file".');
      await r.click(inDrawer("Add file"), { until: drawerClosed, settle: 900 });
      await r.highlight(find.words("GMD-341.pdf"), 1400);
      await r.done("The file is listed in the Files panel. The newest invoice file is the one shown as the invoice.");
    },
  },

  "shipment-update": {
    guide: "Invoices › Keep the shipment up to date",
    run: async (r, { go, ids, addDays }) => {
      await go(`/purchasing/invoices/${ids.shipment}`, "Invoice GMD-352");
      await r.title("Invoices", "Mark the goods as arrived", "Keep the shipment up to date. Checked goods move to Receiving.");
      await r.say('When the goods arrive, open the invoice and click "Edit invoice".');
      await r.click(find.text("Edit invoice"), { until: drawerSays("Item check") });
      await r.say('Set "Shipment" to "Received" and fill in "Received on".');
      await r.choose(fieldInDrawer("Shipment"), "Received");
      await r.type(fieldInDrawer("Received on"), addDays(0));
      await r.say('After the goods are checked against the invoice, set "Item check" to "Verified".');
      await r.choose(fieldInDrawer("Item check"), "Verified");
      await r.say('Click "Save changes".');
      await r.click(inDrawer("Save changes"), { until: drawerClosed, settle: 900 });
      await r.say('The invoice now waits on the Receiving tab under "Ready to receive".');
      await r.click(find.text("Receiving"), { until: pageSays("GMD-352"), settle: 900 });
      await r.highlight(find.row("Ready to receive", "GMD-352"), 2000, { pad: 2 });
      await r.done("Next, the warehouse counts and receives it (see Receiving).");
    },
  },

  "change-schedule": {
    guide: "Invoices › Change the due date or split into installments",
    run: async (r, { go, ids, addDays }) => {
      await go(`/purchasing/invoices/${ids.schedule}`, "Invoice BHC-2231");
      await r.title("Invoices", "Split an invoice into installments", "Change a due date, or split what is open into several payments.");
      await r.say('On the invoice\'s page, click "Change schedule".');
      await r.click(find.text("Change schedule"), { until: drawerSays("Save schedule") });
      await r.say('Each line has an amount and a due date. Click "Add line" to split the amount.');
      await r.click(inDrawer("Add line"), { settle: 300 });
      await r.say("The lines must add up exactly to what is open: here $306.00 now and $306.00 a month later.");
      await r.type(fieldInDrawer("Line 1 amount"), "306.00", { clear: true });
      await r.type(fieldInDrawer("Line 2 amount"), "306.00", { clear: true });
      await r.type(fieldInDrawer("Line 2 due"), addDays(38));
      await r.say('Type a reason, then click "Save schedule".');
      await r.type(fieldInDrawer("Reason"), "Vendor agreed to 2 installments");
      await r.click(inDrawer("Save schedule"), { until: drawerClosed, settle: 900 });
      await r.highlight(find.css('table[aria-label="Schedule"]'), 1600);
      await r.done("The payment schedule now shows both installments with their due dates.");
    },
  },

  "archive-invoice": {
    guide: "Invoices › Archive an invoice entered by mistake",
    run: async (r, { go, ids }) => {
      await go(`/purchasing/invoices/${ids.archive}`, "Invoice NWF-1131");
      await r.title("Invoices", "Archive an invoice entered by mistake", "Archiving hides it from balances, aging and statements. Nothing is deleted.");
      await r.say('Open the invoice and click "Archive".');
      await r.click(find.text("Archive"), { until: pageSays("Archive invoice") });
      await r.say('Type a reason if you like, for example "entered twice", and click "Archive".');
      await r.type(fieldInDrawer("Reason"), "Entered twice");
      await r.click(inDrawer("Archive"), { until: drawerClosed, settle: 1000 });
      await r.done('The invoice shows as archived. "Restore" brings it back if it was archived by mistake.');
    },
  },

  "check-totals": {
    guide: "Invoices › When the items don't add up to the bill",
    run: async (r, { go }) => {
      await go("/purchasing", "invoice needs its totals checked");
      await r.title("Invoices", "When the items don't add up to the bill", "Once the goods are received and checked, Purchasing compares the items with the bill's total.");
      await r.say("If an invoice's items don't add up to its bill, Overview says so. Click \"Show them\".");
      await r.highlight(find.css("[data-testid=overview-totals-to-check]"), 1600);
      await r.click(find.text("Show them"), { until: pageSays("BHC-2279"), settle: 900 });
      await r.say('The "Totals to check" list shows each invoice to look at, tagged "Totals to check". Open the invoice.');
      await r.highlight(find.row("Invoices", "BHC-2279"), 1600, { pad: 2 });
      await r.click(find.text("BHC-2279"), { until: pageSays("The totals don't match"), settle: 900 });
      await r.say("The invoice says by how much the items differ. The bill's total is still what is owed.");
      await r.highlight(find.css("[data-testid=totals-to-check]"), 2000);
      await r.say('Find out why. A forgotten shipping or other charge is added with "Edit invoice", missing items in Receiving.');
      await r.say('If the difference is right, click "Checked…" and say why it stays.');
      await r.click(find.text("Checked…"), { until: drawerSays("Mark checked") });
      await r.type(fieldInDrawer("Why does the difference stay?"), "Billed for 13 bottles, 12 arrived. Vendor will credit 1 bottle.");
      await r.say('Click "Mark checked".');
      await r.click(inDrawer("Mark checked"), { until: drawerClosed, settle: 1000 });
      await r.highlight(find.css("[data-testid=bill-total-panel]"), 2200);
      await r.done('The alert is gone. The "Bill total" panel keeps the difference, the reason and who checked it.');
    },
  },

  "receive-shipment": {
    guide: "Receiving › Receive a full shipment",
    run: async (r, { go }) => {
      await go("/purchasing/receiving", "GMD-360");
      await r.title("Receiving", "Receive a shipment", "Count what arrived, then receive it. Stock goes up only when you receive.");
      await r.say('On the Receiving tab, click the invoice number under "Ready to receive".');
      await r.click(find.text("GMD-360"), { until: pageSays("Invoice GMD-360"), settle: 900 });
      await r.say('Click "Start receiving". Keep "Add to stock (the usual choice)" and click "Start receiving".');
      await r.click(find.text("Start receiving"), { until: drawerSays("When the counted lines are received") });
      await r.click(inDrawer("Start receiving"), { until: drawerClosed, settle: 800 });
      await r.say('Count the goods. If every line matches the invoice, click "Verify all not counted", then "Verify all".');
      await r.click(find.text("Verify all not counted", { exact: false }), { until: drawerSays("Verify all") });
      await r.click(inDrawer("Verify all"), { until: drawerClosed, settle: 800 });
      await r.say('Click "Receive counted". Read the summary, then click "Receive".');
      await r.click(find.text("Receive counted", { exact: false }), { until: drawerSays("will be added to stock") });
      await r.highlight(find.words("will be added to stock", { within: DRAWER }), 1500);
      await r.click(inDrawer("Receive"), { until: drawerClosed, settle: 1200 });
      await r.done('Stock went up by what was counted. The invoice moves to the "Received" list.');
    },
  },

  "count-short": {
    guide: "Receiving › Count a line that came short or over",
    run: async (r, { go, ids }) => {
      await go(`/purchasing/receiving/${ids.countShort}`, "Invoice BHC-2240");
      await r.title("Receiving", "Count a line that came short", "Type what actually arrived and say why it differs.");
      await r.say("Open the invoice from the Receiving tab and start receiving as usual.");
      await r.click(find.text("Start receiving"), { until: drawerSays("When the counted lines are received") });
      await r.click(inDrawer("Start receiving"), { until: drawerClosed, settle: 800 });
      await r.say('Click "Count" on the line that came short.');
      await r.click(find.rowButton("Receiving lines", "VS-FIG-50", "Count"), { until: drawerSays("Quantity that arrived") });
      await r.say('Type the number that actually arrived in "Quantity that arrived".');
      await r.type(fieldInDrawer("Quantity that arrived"), "8", { clear: true });
      await r.say('The number differs, so choose "Why it differs", for example "Short shipped". Then click "Save count".');
      await r.choose(fieldInDrawer("Why it differs"), "Short shipped");
      await r.click(inDrawer("Save count"), { until: drawerClosed, settle: 700 });
      await r.say('Verify the lines that match, then click "Receive counted" and "Receive".');
      await r.click(find.text("Verify all not counted", { exact: false }), { until: drawerSays("Verify all") });
      await r.click(inDrawer("Verify all"), { until: drawerClosed, settle: 600 });
      await r.click(find.text("Receive counted", { exact: false }), { until: drawerSays("will be added to stock") });
      await r.click(inDrawer("Receive"), { until: drawerClosed, settle: 1200 });
      await r.highlight(find.row("Receiving lines", "VS-FIG-50"), 1800, { pad: 2 });
      await r.done('Stock went up by the 8 counted, not the 10 invoiced. The line is listed under "Differences".');
    },
  },

  "items-found-later": {
    guide: "Receiving › Items that arrived but weren't on the invoice",
    run: async (r, { go, ids }) => {
      await go(`/purchasing/receiving/${ids.later}`, "Invoice SBW-0951");
      await r.title("Receiving", "Add items that weren't on the invoice", "For extra items found in the shipment after receiving has begun.");
      await r.say('On the invoice\'s receiving page, click "Add items found later".');
      await r.click(find.text("Add items found later"), { until: drawerSays("Add items") });
      await r.say('Type the "SKU", "Quantity" and "Unit price" (0 if free). "Another item" adds more.');
      await r.type(fieldInDrawer("SKU"), "VS-CITRUS-100");
      await r.type(fieldInDrawer("Quantity"), "2", { clear: true });
      await r.type(fieldInDrawer("Unit price"), "0");
      await r.say('Click "Add items".');
      await r.click(inDrawer("Add items"), { until: drawerClosed, settle: 900 });
      await r.say('The new line shows "Added later". Count and receive it like any other line.');
      await r.highlight(find.row("Receiving lines", "VS-CITRUS-100"), 2200, { pad: 2 });
      await r.done('Lines added later are received without adding stock. If they really are new, use "Add to stock" on the invoice.');
    },
  },

  "pay-invoice": {
    guide: "Payments › Pay one invoice",
    run: async (r, { go, ids, addDays }) => {
      await go(`/purchasing/invoices/${ids.payOne}`, "Invoice NWF-1110");
      await r.title("Payments", "Pay one invoice", "Record the money that left our bank against the invoice it paid.");
      await r.say('Open the invoice and click "Pay this invoice".');
      await r.click(find.text("Pay this invoice"), { until: drawerSays("Pay invoice NWF-1110") });
      await r.say('"Amount paid" starts at what is payable now. Change it if you paid a different amount.');
      await r.highlight(fieldInDrawer("Amount paid"), 1500);
      await r.say('Set "Paid on" to the day the money left, choose the "Method" and type the check number in "Reference".');
      await r.type(fieldInDrawer("Paid on"), addDays(0));
      await r.choose(fieldInDrawer("Method"), "Check");
      await r.type(fieldInDrawer("Reference"), "Check 2114");
      await r.say('Under "Apply to invoices", check the amount sits against this invoice. Then click "Record $504.00".');
      await r.click(inDrawer("Record $504.00"), { until: drawerClosed, settle: 1100 });
      await r.done('The invoice is paid. The payment gets its own number, like PAY-000123, on the Payments tab.');
    },
  },

  "pay-several": {
    guide: "Payments › Pay several invoices with one payment",
    run: async (r, { go, addDays }) => {
      await go("/purchasing/payments", "Record payment");
      await r.title("Payments", "Pay several invoices with one payment", "When one check or wire covers several invoices of the same vendor.");
      await r.say('On the Payments tab, click "Record payment".');
      await r.click(find.text("Record payment"), { until: drawerSays("Money we sent to the vendor.") });
      await r.say('Choose the vendor. Its open invoices appear under "Apply to invoices", earliest due first.');
      await pickVendor(r, fieldInDrawer("Vendor"), "Northwind Fragrance Supply");
      await r.say('Fill in "Amount paid", "Paid on", "Method" and "Reference".');
      await r.type(fieldInDrawer("Amount paid"), "750.00", { clear: true });
      await r.type(fieldInDrawer("Paid on"), addDays(0));
      await r.choose(fieldInDrawer("Method"), "Wire");
      await r.type(fieldInDrawer("Reference"), "Wire 88213");
      await r.say('Click "Fill oldest first" to spread the money over the oldest invoices.');
      await r.click(inDrawer("Fill oldest first"), { settle: 500 });
      await r.say('Check "Applied" and "Kept as an advance" under the table, then click "Record".');
      await r.highlight(find.words("Kept as an advance", { within: DRAWER }), 1600);
      await r.click(inDrawer("Record $750.00"), { until: drawerClosed, settle: 1200 });
      await r.done("One payment, applied to the two oldest invoices. Anything not applied stays with the vendor as an advance.");
    },
  },

  "record-credit": {
    guide: "Credits, refunds and holds › Record a vendor credit memo",
    run: async (r, { go, ids, addDays }) => {
      await go(`/purchasing/invoices/${ids.credit}`, "Invoice BHC-2252");
      await r.title("Credits", "Record a vendor credit memo", "When the vendor sends a credit, record it and use it on the invoice.");
      await r.say('On the invoice\'s page, click "Record credit". The Payments tab has the same button.');
      await r.click(find.text("Record credit"), { until: drawerSays("A credit memo from the vendor lowers what we owe.") });
      await r.say('Fill in "Credit amount" and "Credit date", and choose a "Category".');
      await r.type(fieldInDrawer("Credit amount"), "36.00", { clear: true });
      await r.type(fieldInDrawer("Credit date"), addDays(0));
      await r.choose(fieldInDrawer("Category"), "Pricing error");
      await r.say("Type the vendor's memo number. Each memo number can only be recorded once per vendor.");
      await r.type(fieldInDrawer("Vendor's memo number"), "CM-4471");
      await r.say('To use the credit now, type the amount under "Apply to invoices". Then click "Record credit".');
      await r.type(fieldInDrawer("Apply to BHC-2252"), "36.00", { clear: true });
      await r.click(inDrawer("Record $36.00 credit"), { until: drawerClosed, settle: 1100 });
      await r.done("The credit (CR- number) lowers what is open on the invoice by $36.00.");
    },
  },

  "place-hold": {
    guide: "Credits, refunds and holds › Put money on hold",
    run: async (r, { go, ids }) => {
      await go(`/purchasing/invoices/${ids.hold}`, "Invoice BHC-2263");
      await r.title("Holds", "Put money on hold", "A hold stops part of an invoice from being paid while a problem is sorted out.");
      await r.say('On the invoice\'s page, click "Place hold".');
      await r.click(find.text("Place hold"), { until: drawerSays("A hold keeps an amount from being paid") });
      await r.say('Type the "Amount to hold". Leave it empty to hold everything that is open.');
      await r.type(fieldInDrawer("Amount to hold"), "39.00");
      await r.say('Choose "Why", and add the details in "Notes".');
      await r.choose(fieldInDrawer("Why"), "Goods missing");
      await r.type(fieldInDrawer("Notes"), "2 bottles short; vendor to ship or credit");
      await r.say('Click "Place hold".');
      await r.click(inDrawer("Place hold"), { until: drawerClosed, settle: 1000 });
      await r.say('"Payable now" leaves out the $39.00 on hold. What is owed doesn\'t change.');
      await r.highlight("[...document.querySelectorAll('p')].find((p) => p.innerText.trim() === 'Payable now')?.parentElement || null", 2000);
      await r.done('To end the hold, click "Release" in the invoice\'s Holds panel and give a reason.');
    },
  },

  "move-payment": {
    guide: "Fixing mistakes › Move a payment to another invoice",
    run: async (r, { go, ids }) => {
      await go(`/purchasing/invoices/${ids.moveFrom}`, "Invoice GMD-384");
      await r.title("Fixing mistakes", "Move a payment to the right invoice", "When a payment went on the wrong invoice of the same vendor.");
      await r.say('On the invoice\'s page, find the payment under "Payments and credits applied" and click "Move".');
      await r.click(find.rowButton("Payments and credits applied", "PAY-", "Move"), { until: drawerSays("Move to invoice") });
      await r.say('Choose "Move to invoice". Only the same vendor\'s other open invoices are listed.');
      await r.choose(fieldInDrawer("Move to invoice"), "GMD-389");
      await r.say('"Amount" starts at everything the payment has on this invoice. Lower it to move only part.');
      await r.highlight(fieldInDrawer("Amount"), 1300);
      await r.say('Type a reason and click "Move".');
      await r.type(fieldInDrawer("Reason"), "ACH 55102 was for GMD-389");
      await r.click(inDrawer("Move $216.00"), { until: drawerClosed, settle: 1100 });
      await r.done("This invoice is open again, and the payment now sits on GMD-389. Both moves are kept in the history.");
    },
  },

  "reverse-payment": {
    guide: "Fixing mistakes › Reverse a payment or credit",
    run: async (r, { go, ids }) => {
      await go(`/purchasing/payments/${ids.reversePayment}`, "Payment PAY-");
      await r.title("Fixing mistakes", "Reverse a payment", "For a payment recorded by mistake, or one the bank returned.");
      await r.say('Open the payment from the Payments tab and click "Reverse".');
      await r.click(find.text("Reverse"), { until: drawerSays("What happened") });
      await r.say('Choose what happened. Here the bank returned the check.');
      await r.choose(fieldInDrawer("What happened"), "Failed: returned by the bank");
      await r.say('Type a reason and click "Continue".');
      await r.type(fieldInDrawer("Reason"), "Check 3310 returned by the bank");
      await r.click(inDrawer("Continue"), { until: drawerSays("Confirm reversal") });
      await r.say('Read the summary: it lists the invoices that become open again. Click "Confirm reversal".');
      await r.click(inDrawer("Confirm reversal"), { until: drawerClosed, settle: 1100 });
      await r.done("The payment is marked failed and GMD-371 is open again. A reversal can't be undone.");
    },
  },

  reports: {
    guide: "Reports and the nightly checks",
    run: async (r, { go }) => {
      await go("/purchasing/reports", "Aging");
      await r.page.evaluate(`(() => { HTMLAnchorElement.prototype.click = function () {}; window.open = () => null; return true; })()`);
      await r.title("Reports", "Reports for the bookkeeper", "Aging, vendor statements and CSV files, all worked out from recorded invoices and payments.");
      await r.say('"Aging" shows open amounts by how late they are, on any day. Choose "As of" and, if you like, a vendor.');
      await r.highlight(find.css('table[aria-label="Aging by vendor"]'), 1800);
      await r.say('"Vendor statement" lists one vendor\'s invoices, payments and credits between two dates.');
      await pickVendor(r, find.field("Vendor for the statement"), "Northwind Fragrance Supply");
      await r.wait(`!!document.querySelector('table[aria-label="Statement"] tbody tr')`, "the statement");
      await r.live(500);
      await r.highlight(find.css('table[aria-label="Statement"]'), 1800);
      await r.say('In "Exports", set the dates, then click a button to download a CSV file.');
      await r.click(find.text("Download open amounts"), { settle: 900 });
      await r.done('Each file ends with a "CONTROL TOTAL" row. Check it against the screen before sending it.');
    },
  },

  "give-access": {
    guide: "Access and permissions › Give a new employee access",
    run: async (r, { go }) => {
      await go("/users", "Jordan Lee");
      await r.title("Access", "Give a new person access", "Switch on their Purchasing permissions, then open the area to people who have them.");
      await r.say('In the account menu at the top right, choose "Users". On the person\'s row, click the "Edit Permissions" icon.');
      await r.click("[...document.querySelectorAll('tr')].find((row) => row.innerText.includes('Jordan Lee'))?.querySelector('[aria-label=\"Edit Permissions\"]') || null", { until: "!!document.querySelector('.MuiDialog-paper')", settle: 900 });
      await r.say('Switch on what the job needs. A warehouse receiver needs "receiving.receive".');
      await r.click(
        "[...document.querySelectorAll('.MuiDialog-paper .MuiTypography-caption')].find((s) => s.innerText.trim() === 'receiving.receive')?.parentElement?.parentElement?.querySelector('.MuiSwitch-root') || null",
        { settle: 400 }
      );
      await r.say('Click "Save Permissions".');
      await r.click(find.text("Save Permissions"), { until: "!document.querySelector('.MuiDialog-paper')", settle: 700 });
      await r.say('Then open Purchasing, Settings, and click "Change" on each area the person needs.');
      await r.click(find.text("Purchasing"), { until: pageSays("Overview"), settle: 600 });
      await r.click(find.text("Settings"), { until: pageSays("Who sees it"), settle: 700 });
      await r.click(find.text("Change Receiving"), { until: drawerSays("Who sees it") });
      await r.say('Set "Who sees it" to "Everyone with the permission" and type a reason.');
      await r.choose(fieldInDrawer("Who sees it"), "Everyone with the permission");
      await r.type(fieldInDrawer("Reason"), "Jordan starts receiving this week");
      await r.say('Click "Review change", then "Confirm change".');
      await r.click(inDrawer("Review change"), { until: drawerSays("Confirm change"), settle: 500 });
      await r.click(inDrawer("Confirm change"), { until: drawerClosed, settle: 900 });
      await r.done("Ask the person to sign out and sign in again. New permissions show after a fresh sign-in.");
    },
  },

  tour: {
    guide: "Finding your way",
    run: async (r, { go }) => {
      await go("/purchasing", "When it is due");
      await r.title("Getting started", "Find your way around Purchasing", 'Everything is under "Purchasing" in the top menu, in seven tabs.');
      await r.say('"Overview" shows what we owe, what is due soon, and anything that needs attention.', { step: false });
      await r.say('"Invoices" lists every invoice. Search by number or vendor, and click one to open it.', { step: false, read: 600 });
      await r.click(find.text("Invoices"), { until: pageSays("New invoice"), settle: 900 });
      await r.hold(1800);
      await r.say('"Receiving" is where the warehouse counts and receives what arrived.', { step: false, read: 600 });
      await r.click(find.text("Receiving"), { until: pageSays("Ready to receive"), settle: 900 });
      await r.hold(1600);
      await r.say('"Payments" lists every payment, credit and refund, each with its own number.', { step: false, read: 600 });
      await r.click(find.text("Payments"), { until: pageSays("Record payment"), settle: 900 });
      await r.hold(1600);
      await r.say('"Vendors" keeps each vendor\'s details, terms, contacts and documents.', { step: false, read: 600 });
      await r.click(find.text("Vendors"), { until: pageSays("New vendor"), settle: 900 });
      await r.hold(1600);
      await r.say('"Reports" has aging, statements and files for the bookkeeper. "Settings" is for admins.', { step: false, read: 600 });
      await r.click(find.text("Reports"), { until: pageSays("Vendor statement"), settle: 900 });
      await r.hold(1800);
      await r.done("Each job has its own short clip in this guide.");
    },
  },
};

module.exports = { CLIPS, DRAWER, LINE, inDrawer, fieldInDrawer, drawerSays, drawerClosed, pageSays, pickVendor, chooseFile };
