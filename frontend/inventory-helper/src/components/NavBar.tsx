import { useEffect, useState, type CSSProperties } from "react";
import { useNavigate, Link, useLocation } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { People as PeopleIcon, Lock as LockIcon } from '@mui/icons-material';
import { usePurchasingMenu } from "../purchasing/menu";
import { useOpexMenu } from "../opex/menu";
import { securityApi } from "../services/securityApi";

type DropdownId = "orders" | "fulfilment" | "analytics" | "utilities" | "tools" | "user";

/** A link in one of the menu's dropdowns. Shown when the user has its menu key (menuKey, else key); adminOnly: admins only. */
type NavItem = { key: string; label: string; path: string; menuKey?: string; adminOnly?: boolean };

// The main menu: Products, Orders, Fulfilment, Purchasing, Analytics, Utilities, Tools. Moving an item between
// sections changes nothing about who sees it: that is the item's own menu key (Users page), and admins see everything.
const ORDERS_ITEMS: NavItem[] = [
  { key: "orders", label: "Marketplace Orders", path: "/orders/showAll" },
  { key: "hbaOrders", label: "HBA Orders", path: "/hba-orders" },
];

const FULFILMENT_ITEMS: NavItem[] = [
  { key: "whatnot-fulfillment", menuKey: "whatnotFulfillment", label: "Whatnot Fulfillment", path: "/whatnot-fulfillment" },
  { key: "tiktok-fulfillment", menuKey: "tiktokFulfillment", label: "TikTok Fulfillment", path: "/tiktok-fulfillment" },
  { key: "returns", menuKey: "returns", label: "Returns", path: "/returns" },
];

const ANALYTICS_ITEMS: NavItem[] = [
  { key: "whatnotAnalytics", label: "Whatnot Fulfillment Analytics", path: "/whatnot-fulfillment-analytics" },
  { key: "tiktokAnalytics", label: "TikTok Fulfillment Analytics", path: "/tiktok-fulfillment-analytics" },
  { key: "tiktokSortingAnalytics", label: "TikTok Sorting Analytics", path: "/tiktok-sorting-analytics" },
  { key: "hbaAnalytics", label: "HBA Analytics", path: "/hba-analytics" },
  { key: "sortingAnalytics", label: "Sorting Analytics", path: "/sorting-analytics" },
  { key: "packingAnalytics", label: "Packing Analytics", path: "/packing-analytics" },
  { key: "operationsCost", label: "Operations Cost", path: "/operations-cost" },
];

const UTILITIES_ITEMS: NavItem[] = [
  { key: "customer-service", menuKey: "customerService", label: "Customer Service", path: "/customer-service" },
  { key: "brands", menuKey: "brands", label: "Brands", path: "/brands" },
  { key: "label-generator", menuKey: "labelGenerator", label: "Label Generator", path: "/label-generator" },
  { key: "sku-merge", menuKey: "skuMerge", label: "SKU Merge", path: "/sku-merge" },
  { key: "audit-log", label: "Audit Log", path: "/audit-log", adminOnly: true },
];

// Change SKU is for the owner only; the server refuses everyone else.
const OWNER_UTILITIES_ITEMS: NavItem[] = UTILITIES_ITEMS.flatMap((item) =>
  item.key === "sku-merge" ? [{ key: "change-sku", label: "Change SKU", path: "/change-sku", adminOnly: true }, item] : [item]
);

const TOOLS_ITEMS: NavItem[] = [
  { key: "invoice-tracker", menuKey: "invoiceTracker", label: "Invoice Tracker", path: "/invoice-tracker" },
  { key: "sales", menuKey: "sales", label: "Sales Tracker", path: "/sales" },
  { key: "price-scanner", menuKey: "priceScanner", label: "Price Scanner", path: "/price-scanner" },
  { key: "packing", menuKey: "packing", label: "Packing", path: "/orders/packingMode" },
  { key: "pricelist", menuKey: "pricelist", label: "PriceList", path: "/price-list" },
  { key: "inventory-checklist", label: "Inventory Checklist", path: "/inventory-checklist", adminOnly: true },
  { key: "daily-checklist", menuKey: "dailyChecklist", label: "Daily Checklist", path: "/daily-checklist" },
  { key: "barcode-scan", menuKey: "barcodeScan", label: "Barcode Scan", path: "/barcode-scan" },
];

function NavBar() {
  const [isOpen, setIsOpen] = useState(false);
  const [activeDropdown, setActiveDropdown] = useState<DropdownId | null>(null);
  const navigate = useNavigate();
  const location = useLocation();
  const { user, logout, hasMenuAccess, isLoading, isAuthenticated, permissions } = useAuth();
  // Purchasing shows only when the server says an area is open for this user (checked after sign-in and when the
  // window regains focus; any failure hides it). Vendors is a tab inside Purchasing.
  const purchasingMenu = usePurchasingMenu(isAuthenticated, permissions);
  // Operating Expenses: shown only to people the section owner has given access (asked of the server).
  const opexMenu = useOpexMenu(isAuthenticated);
  // Access review and Change SKU: the owner only (asked of the server; the owner is always an admin, so nobody else asks).
  const [isOwner, setIsOwner] = useState(false);
  useEffect(() => {
    let live = true;
    if (!isAuthenticated || user?.role !== "admin") {
      setIsOwner(false);
      return undefined;
    }
    securityApi
      .status()
      .then((s) => live && setIsOwner(Boolean(s.isOwner)))
      .catch(() => live && setIsOwner(false));
    return () => {
      live = false;
    };
  }, [isAuthenticated, user?.id, user?.role]);

  const toggleNavbar = () => {
    setIsOpen(!isOpen);
  };

  const toggleDropdown = (dropdown: DropdownId) => {
    setActiveDropdown((prev) => (prev === dropdown ? null : dropdown));
  };

  useEffect(() => {
    setActiveDropdown(null);
  }, [location.pathname]);

  useEffect(() => {
    const onDocumentClick = (event: MouseEvent) => {
      // A click inside any dropdown (its button or its list) is handled there.
      const target = event.target;
      if (target instanceof Element && target.closest("[data-nav-dropdown]")) {
        return;
      }
      setActiveDropdown(null);
    };

    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setActiveDropdown(null);
      }
    };

    document.addEventListener("mousedown", onDocumentClick);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("mousedown", onDocumentClick);
      document.removeEventListener("keydown", onEscape);
    };
  }, []);

  const handleHomeClick = () => {
    // Navigate to products page
    navigate('/products', { state: { clearFilters: true } });
  };

  const handleLogout = () => {
    logout();
    navigate("/login");
    setActiveDropdown(null);
  };

  const canSee = (item: NavItem) =>
    item.adminOnly ? user?.role === "admin" : hasMenuAccess(item.menuKey || item.key);
  const isPathActive = (path: string) =>
    location.pathname === path ||
    (path !== "/" && location.pathname.startsWith(path));

  const navLinkBase = {
    cursor: "pointer",
    background: "none",
    border: "none",
    color: "#334155",
    padding: "0.9rem 0.75rem 0.8rem",
    margin: "0 0.15rem",
    fontSize: "15px",
    fontWeight: 500,
    borderBottom: "2px solid transparent",
    lineHeight: 1.2,
    textDecoration: "none",
    transition: "color 0.15s ease, border-color 0.15s ease",
  };
  const dropdownCardStyle: CSSProperties = {
    position: "absolute",
    top: "100%",
    zIndex: 1300,
    minWidth: "220px",
    padding: "0.35rem 0",
    border: "1px solid #e2e8f0",
    borderRadius: "10px",
    boxShadow: "0 10px 30px rgba(15, 23, 42, 0.12)",
    backgroundColor: "#fff",
    opacity: 1,
    pointerEvents: "auto",
  };

  /** One dropdown section; nothing when the user sees none of its items. Underlined while open or on one of its pages. */
  const renderDropdown = (id: DropdownId, label: string, items: NavItem[], align: "left" | "right" = "left") => {
    const visible = items.filter(canSee);
    if (visible.length === 0) return null;
    const open = activeDropdown === id;
    const highlighted = open || visible.some((item) => isPathActive(item.path));
    return (
      <li className="nav-item dropdown" style={{ position: "relative" }} data-nav-dropdown>
        <button
          className="btn btn-link nav-link dropdown-toggle"
          onClick={() => toggleDropdown(id)}
          aria-expanded={open}
          style={{
            ...navLinkBase,
            color: highlighted ? "#0f172a" : "#334155",
            borderBottomColor: highlighted ? "#0f172a" : "transparent",
          }}
        >
          {label}
        </button>
        {open && (
          <div className="dropdown-menu show" style={{ ...(align === "right" ? { right: "0" } : { left: "0" }), ...dropdownCardStyle }}>
            {visible.map((item) => (
              <Link
                key={item.key}
                className="dropdown-item"
                to={item.path}
                onClick={() => setActiveDropdown(null)}
                style={{
                  padding: "9px 14px",
                  textDecoration: "none",
                  color: "#334155",
                  display: "block",
                  fontSize: "14px",
                  fontWeight: 500,
                }}
              >
                {item.label}
              </Link>
            ))}
          </div>
        )}
      </li>
    );
  };

  // If still loading permissions, show minimal navbar
  if (isLoading) {
    return (
      <div>
        <nav
          className="navbar navbar-expand-lg navbar-light"
          style={{
            position: "relative",
            backgroundColor: "#ffffff",
            borderBottom: "1px solid #e5e7eb",
          }}
        >
          <div className="navbar-brand" style={{ position: "relative", zIndex: 1, fontWeight: 700, color: "#0f172a" }}>
            Inventoz
          </div>
          <div style={{ marginLeft: 'auto', padding: '0.5rem 1rem' }}>
            Loading...
          </div>
        </nav>
      </div>
    );
  }

  return (
    <div>
      <nav
        className="navbar navbar-expand-lg navbar-light"
        style={{
          position: "relative",
          zIndex: 1200,
          isolation: "isolate",
          backgroundColor: "#ffffff",
          borderBottom: "1px solid #e5e7eb",
          boxShadow: "0 1px 0 rgba(15,23,42,0.03)",
          minHeight: "64px",
        }}
      >
        <Link
          className="navbar-brand"
          to="/"
          style={{
            position: "relative",
            zIndex: 1,
            fontWeight: 700,
            color: "#0f172a",
            letterSpacing: "0.2px",
            marginRight: "1.25rem",
          }}
        >
          Inventoz
        </Link>
        <button className="navbar-toggler" type="button" onClick={toggleNavbar}>
          <span className="navbar-toggler-icon"></span>
        </button>

        <div
          className={`collapse navbar-collapse ${isOpen ? "show" : ""}`}
          id="navbarSupportedContent"
          style={{ position: "relative", zIndex: 1201, flexGrow: 1 }}
        >
          <ul
            className="navbar-nav mr-auto"
            style={{
              display: "flex",
              alignItems: "center",
              flexWrap: "wrap",
              rowGap: "0.1rem",
            }}
          >
            {hasMenuAccess("products") && (
              <li className="nav-item">
                <button
                  className="nav-link btnk"
                  onClick={handleHomeClick}
                  style={{
                    ...navLinkBase,
                    color: isPathActive("/products") ? "#0f172a" : "#334155",
                    borderBottomColor: isPathActive("/products") ? "#0f172a" : "transparent",
                  }}
                >
                  Products
                </button>
              </li>
            )}
            {renderDropdown("orders", "Orders", ORDERS_ITEMS)}
            {renderDropdown("fulfilment", "Fulfilment", FULFILMENT_ITEMS)}
            {purchasingMenu.purchasing && (
              <li className="nav-item">
                <Link
                  className="nav-link"
                  to="/purchasing"
                  style={{
                    ...navLinkBase,
                    color: isPathActive("/purchasing") ? "#0f172a" : "#334155",
                    borderBottomColor: isPathActive("/purchasing") ? "#0f172a" : "transparent",
                  }}
                >
                  Purchasing
                </Link>
              </li>
            )}
            {opexMenu && (
              <li className="nav-item">
                <Link
                  className="nav-link"
                  to="/expenses"
                  style={{
                    ...navLinkBase,
                    color: isPathActive("/expenses") ? "#0f172a" : "#334155",
                    borderBottomColor: isPathActive("/expenses") ? "#0f172a" : "transparent",
                  }}
                >
                  Expenses
                </Link>
              </li>
            )}
            {renderDropdown("analytics", "Analytics", ANALYTICS_ITEMS)}
            {renderDropdown("utilities", "Utilities", isOwner ? OWNER_UTILITIES_ITEMS : UTILITIES_ITEMS)}
            {renderDropdown("tools", "Tools", TOOLS_ITEMS, "right")}
          </ul>
        </div>
        {user && (
          <div
            className="navbar-nav ml-auto"
            style={{
              position: "relative",
              zIndex: 1202,
              display: "flex",
              alignItems: "center",
              gap: "0.3rem",
              marginLeft: "auto",
            }}
            data-nav-dropdown
          >
            <div
              style={{
                fontSize: "12px",
                fontWeight: 700,
                color: "#f59e0b",
                letterSpacing: "1.5px",
                textTransform: "uppercase",
                padding: "0.25rem 0.4rem",
                marginRight: "0.15rem",
                whiteSpace: "nowrap",
              }}
            >
              {user.role}
            </div>
            <div className="nav-item dropdown">
              <button
                className="btn btn-link nav-link dropdown-toggle"
                onClick={() => toggleDropdown("user")}
                style={{ 
                  ...navLinkBase,
                  borderBottomColor: activeDropdown === "user" ? "#0f172a" : "transparent",
                  padding: "0.6rem 0.75rem 0.55rem",
                  display: "flex",
                  alignItems: "center",
                  gap: "0.5rem"
                }}
              >
                <svg 
                  width="20" 
                  height="20" 
                  fill="currentColor" 
                  viewBox="0 0 16 16"
                >
                  <path d="M8 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm2-3a2 2 0 1 1-4 0 2 2 0 0 1 4 0zm4 8c0 1-1 1-1 1H3s-1 0-1-1 1-4 6-4 6 3 6 4zm-1-.004c-.001-.246-.154-.986-.832-1.664C11.516 10.68 10.289 10 8 10c-2.29 0-3.516.68-4.168 1.332-.678.678-.83 1.418-.832 1.664h10z"/>
                </svg>
              </button>
              {activeDropdown === "user" && (
                <div 
                  className="dropdown-menu show" 
                  style={{
                    right: "0",
                    ...dropdownCardStyle,
                    minWidth: "240px",
                    padding: "0",
                  }}
                >
                  <div className="dropdown-item-text">
                    <div style={{ 
                      padding: "12px 16px"
                    }}>
                      <div style={{ 
                        fontWeight: "600", 
                        fontSize: "15px", 
                        color: "#212529",
                        marginBottom: "4px",
                        lineHeight: "1.2"
                      }}>
                        {user.name || user.username}
                      </div>
                      <div style={{ 
                        fontSize: "13px", 
                        color: "#6c757d",
                        lineHeight: "1.2"
                      }}>
                        {user.name && (
                          <div style={{ marginBottom: "2px" }}>
                            {user.username}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="dropdown-divider" style={{ margin: "0" }}></div>
                  <Link
                    className="dropdown-item"
                    to="/account/security"
                    onClick={() => setActiveDropdown(null)}
                    style={{
                      background: "none",
                      border: "none",
                      width: "100%",
                      textAlign: "left",
                      padding: "12px 16px",
                      textDecoration: "none",
                      color: "#212529",
                      display: "flex",
                      alignItems: "center",
                      gap: "8px",
                      fontSize: "14px",
                      transition: "background-color 0.15s ease-in-out"
                    }}
                    onMouseEnter={(e) => e.currentTarget.style.backgroundColor = "#f8fafc"}
                    onMouseLeave={(e) => e.currentTarget.style.backgroundColor = "transparent"}
                  >
                    <LockIcon sx={{ fontSize: 16 }} />
                    Security
                  </Link>
                  {isOwner && (
                    <Link
                      className="dropdown-item"
                      to="/access-review"
                      onClick={() => setActiveDropdown(null)}
                      style={{
                        background: "none",
                        border: "none",
                        width: "100%",
                        textAlign: "left",
                        padding: "12px 16px",
                        textDecoration: "none",
                        color: "#212529",
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        fontSize: "14px",
                        transition: "background-color 0.15s ease-in-out"
                      }}
                      onMouseEnter={(e) => e.currentTarget.style.backgroundColor = "#f8fafc"}
                      onMouseLeave={(e) => e.currentTarget.style.backgroundColor = "transparent"}
                    >
                      <PeopleIcon sx={{ fontSize: 16 }} />
                      Access review
                    </Link>
                  )}
                  {isOwner && (
                    <Link
                      className="dropdown-item"
                      to="/security-history"
                      onClick={() => setActiveDropdown(null)}
                      style={{
                        background: "none",
                        border: "none",
                        width: "100%",
                        textAlign: "left",
                        padding: "12px 16px",
                        textDecoration: "none",
                        color: "#212529",
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        fontSize: "14px",
                        transition: "background-color 0.15s ease-in-out"
                      }}
                      onMouseEnter={(e) => e.currentTarget.style.backgroundColor = "#f8fafc"}
                      onMouseLeave={(e) => e.currentTarget.style.backgroundColor = "transparent"}
                    >
                      <LockIcon sx={{ fontSize: 16 }} />
                      Security history
                    </Link>
                  )}
                  <div className="dropdown-divider" style={{ margin: "0" }}></div>
                  {hasMenuAccess('users') && (
                    <>
                      <Link
                        className="dropdown-item"
                        to="/users"
                        onClick={() => setActiveDropdown(null)}
                        style={{ 
                          background: "none", 
                          border: "none", 
                          width: "100%", 
                          textAlign: "left",
                          padding: "12px 16px",
                          textDecoration: "none",
                          color: "#212529",
                          display: "flex",
                          alignItems: "center",
                          gap: "8px",
                          fontSize: "14px",
                          transition: "background-color 0.15s ease-in-out"
                        }}
                        onMouseEnter={(e) => e.currentTarget.style.backgroundColor = "#f8fafc"}
                        onMouseLeave={(e) => e.currentTarget.style.backgroundColor = "transparent"}
                      >
                        <PeopleIcon sx={{ fontSize: 16 }} />
                        Users
                      </Link>
                      <div className="dropdown-divider" style={{ margin: "0" }}></div>
                    </>
                  )}
                  <button
                    className="dropdown-item"
                    onClick={handleLogout}
                    style={{ 
                      background: "none", 
                      border: "none", 
                      width: "100%", 
                      textAlign: "left",
                      padding: "12px 16px",
                      color: "#dc3545",
                      fontSize: "14px",
                      cursor: "pointer",
                      transition: "background-color 0.15s ease-in-out"
                    }}
                    onMouseEnter={(e) => e.currentTarget.style.backgroundColor = "#f8fafc"}
                    onMouseLeave={(e) => e.currentTarget.style.backgroundColor = "transparent"}
                  >
                    Logout
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </nav>
    </div>
  );
}

export default NavBar;
