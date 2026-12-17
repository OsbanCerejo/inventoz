// Routes of the Shipping tab (Dec 17): the shippers' invoices, and one of them on the same page as any other invoice.
// Shipping is part of the Invoices area: the same setting and permissions.
import { Route, Routes } from "react-router-dom";
import InvoiceDetail from "../InvoiceDetail";
import ShippingList from "./ShippingList";

export default function ShippingArea({ isAdmin }: { isAdmin: boolean }) {
  return (
    <Routes>
      <Route index element={<ShippingList />} />
      <Route path=":invoiceId" element={<InvoiceDetail isAdmin={isAdmin} section="shipping" />} />
    </Routes>
  );
}
