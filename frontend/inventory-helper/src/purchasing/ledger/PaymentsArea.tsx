// Routes of the Payments area: payments and credits, and one transaction.
import { Route, Routes } from "react-router-dom";
import PaymentList from "./PaymentList";
import PaymentDetail from "./PaymentDetail";

export default function PaymentsArea({ isAdmin }: { isAdmin: boolean }) {
  return (
    <Routes>
      <Route index element={<PaymentList />} />
      <Route path=":paymentId" element={<PaymentDetail isAdmin={isAdmin} />} />
    </Routes>
  );
}
