// Routes of the Vendors area: the list and one vendor's profile with its tabs.
import { Route, Routes } from "react-router-dom";
import VendorList from "./VendorList";
import VendorDetail from "./VendorDetail";

export default function VendorsArea() {
  return (
    <Routes>
      <Route index element={<VendorList />} />
      <Route path=":vendorId/*" element={<VendorDetail />} />
    </Routes>
  );
}
