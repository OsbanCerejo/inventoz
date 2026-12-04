import { Box, Chip, InputAdornment, Tab, Tabs, TextField } from "@mui/material";
import SearchIcon from "@mui/icons-material/Search";
import { tokens } from "./tokens";

export interface SavedView {
  key: string;
  label: string;
  count?: number;
}

export interface FilterOption {
  key: string;
  label: string;
}

export interface FilterBarProps {
  views?: SavedView[];
  view?: string;
  onViewChange?: (key: string) => void;
  search: string;
  onSearchChange: (text: string) => void;
  searchPlaceholder?: string;
  filters?: FilterOption[];
  activeFilters?: Set<string>;
  onToggleFilter?: (key: string) => void;
}

/** Saved views with counts, a search box and toggle filters, in one row that wraps on narrow screens. */
export function FilterBar({
  views = [],
  view,
  onViewChange,
  search,
  onSearchChange,
  searchPlaceholder = "Search",
  filters = [],
  activeFilters,
  onToggleFilter,
}: FilterBarProps) {
  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 1.5 }}>
      {views.length > 0 && (
        <Tabs
          value={view ?? views[0].key}
          onChange={(_, key: string) => onViewChange?.(key)}
          variant="scrollable"
          allowScrollButtonsMobile
          sx={{ minHeight: 40, borderBottom: `1px solid ${tokens.color.line}` }}
        >
          {views.map((v) => (
            <Tab
              key={v.key}
              value={v.key}
              sx={{ minHeight: 40, textTransform: "none" }}
              label={v.count === undefined ? v.label : `${v.label} (${v.count})`}
            />
          ))}
        </Tabs>
      )}
      <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1, alignItems: "center" }}>
        <TextField
          size="small"
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder={searchPlaceholder}
          inputProps={{ "aria-label": searchPlaceholder, style: { fontSize: 16 } }}
          InputProps={{
            startAdornment: (
              <InputAdornment position="start">
                <SearchIcon fontSize="small" />
              </InputAdornment>
            ),
          }}
          sx={{ flex: "1 1 240px", maxWidth: 420, bgcolor: tokens.color.surface }}
        />
        {filters.map((f) => {
          const on = Boolean(activeFilters?.has(f.key));
          return (
            <Chip
              key={f.key}
              label={f.label}
              color={on ? "primary" : "default"}
              variant={on ? "filled" : "outlined"}
              onClick={() => onToggleFilter?.(f.key)}
              aria-pressed={on}
            />
          );
        })}
      </Box>
    </Box>
  );
}
