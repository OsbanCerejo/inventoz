// Routes of the Invoices area: the list and one invoice.
import { Route, Routes } from "react-router-dom";
import InvoiceList from "./InvoiceList";
import InvoiceDetail from "./InvoiceDetail";

export default function InvoicesArea({ isAdmin }: { isAdmin: boolean }) {
  return (
    <Routes>
      <Route index element={<InvoiceList />} />
      <Route path=":invoiceId" element={<InvoiceDetail isAdmin={isAdmin} section="invoices" />} />
    </Routes>
  );
}
