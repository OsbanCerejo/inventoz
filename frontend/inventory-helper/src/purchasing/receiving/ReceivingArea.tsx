// Routes of the Receiving area (Release 5): the invoices to receive, one invoice's receiving page, and the list of
// received lines that differ from their invoice.
import { Route, Routes } from "react-router-dom";
import ReceivingList from "./ReceivingList";
import ReceivingPage from "./ReceivingPage";
import DifferencesList from "./DifferencesList";

export default function ReceivingArea() {
  return (
    <Routes>
      <Route index element={<ReceivingList />} />
      <Route path="differences" element={<DifferencesList />} />
      <Route path=":invoiceId" element={<ReceivingPage />} />
    </Routes>
  );
}
