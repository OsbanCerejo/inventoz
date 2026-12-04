import { useMemo, useState, type ReactNode } from "react";
import {
  Box,
  Checkbox,
  CircularProgress,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableFooter,
  TableHead,
  TableRow,
  TableSortLabel,
} from "@mui/material";
import { tokens } from "./tokens";

export interface Column<Row> {
  key: string;
  label: string;
  /** Numbers and money are right-aligned and use tabular figures. */
  align?: "left" | "right" | "center";
  width?: number | string;
  render: (row: Row) => ReactNode;
  /** Value used for sorting; the column is sortable only when given. */
  sortValue?: (row: Row) => string | number | null;
  /** Content of the totals row for this column. */
  total?: (rows: Row[]) => ReactNode;
}

export interface DataTableProps<Row> {
  rows: Row[];
  columns: Column<Row>[];
  rowKey: (row: Row) => string | number;
  loading?: boolean;
  /** Shown when there are no rows. Say what is missing and what to do. */
  empty?: ReactNode;
  onRowClick?: (row: Row) => void;
  selectable?: boolean;
  selected?: Set<string | number>;
  onSelectedChange?: (next: Set<string | number>) => void;
  /** Height of the scroll box; the header and totals stay visible inside it. */
  maxHeight?: number | string;
  caption?: string;
}

type Sort = { key: string; dir: "asc" | "desc" } | null;

/**
 * The standard Purchasing table: sticky header and totals, right-aligned numbers, sorting, selection,
 * explicit loading and empty states. Wide tables scroll inside their own box, never the page.
 */
export function DataTable<Row>({
  rows,
  columns,
  rowKey,
  loading = false,
  empty = "Nothing to show.",
  onRowClick,
  selectable = false,
  selected,
  onSelectedChange,
  maxHeight = 560,
  caption,
}: DataTableProps<Row>) {
  const [sort, setSort] = useState<Sort>(null);

  const sorted = useMemo(() => {
    if (!sort) return rows;
    const col = columns.find((c) => c.key === sort.key);
    if (!col?.sortValue) return rows;
    const value = col.sortValue;
    const dir = sort.dir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const x = value(a);
      const y = value(b);
      if (x === y) return 0;
      if (x === null) return 1; // blanks last, either direction
      if (y === null) return -1;
      return x < y ? -dir : dir;
    });
  }, [rows, columns, sort]);

  const hasTotals = columns.some((c) => c.total);
  const keys = sorted.map(rowKey);
  const allSelected = selectable && keys.length > 0 && keys.every((k) => selected?.has(k));
  const someSelected = selectable && keys.some((k) => selected?.has(k));

  const toggle = (key: string | number) => {
    if (!onSelectedChange) return;
    const next = new Set(selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    onSelectedChange(next);
  };
  const toggleAll = () => onSelectedChange?.(allSelected ? new Set() : new Set(keys));

  const clickSort = (key: string) =>
    setSort((s) => (s?.key !== key ? { key, dir: "asc" } : s.dir === "asc" ? { key, dir: "desc" } : null));

  const numeric = { fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" } as const;
  const colSpan = columns.length + (selectable ? 1 : 0);

  return (
    <TableContainer
      sx={{ maxHeight, border: `1px solid ${tokens.color.line}`, borderRadius: `${tokens.radius}px`, bgcolor: tokens.color.surface }}
    >
      <Table stickyHeader size="small" aria-label={caption}>
        <TableHead>
          <TableRow>
            {selectable && (
              <TableCell padding="checkbox" sx={{ bgcolor: tokens.color.surface2 }}>
                <Checkbox
                  size="small"
                  checked={allSelected}
                  indeterminate={!allSelected && someSelected}
                  onChange={toggleAll}
                  inputProps={{ "aria-label": "Select all rows" }}
                />
              </TableCell>
            )}
            {columns.map((c) => (
              <TableCell
                key={c.key}
                align={c.align ?? "left"}
                sx={{ width: c.width, bgcolor: tokens.color.surface2 }}
                sortDirection={sort?.key === c.key ? sort.dir : false}
              >
                {c.sortValue ? (
                  <TableSortLabel
                    active={sort?.key === c.key}
                    direction={sort?.key === c.key ? sort.dir : "asc"}
                    onClick={() => clickSort(c.key)}
                  >
                    {c.label}
                  </TableSortLabel>
                ) : (
                  c.label
                )}
              </TableCell>
            ))}
          </TableRow>
        </TableHead>
        <TableBody>
          {loading && (
            <TableRow>
              <TableCell colSpan={colSpan} align="center" sx={{ py: 6 }}>
                <CircularProgress size={24} aria-label="Loading" />
              </TableCell>
            </TableRow>
          )}
          {!loading && sorted.length === 0 && (
            <TableRow>
              <TableCell colSpan={colSpan} align="center" sx={{ py: 6, color: tokens.color.muted }}>
                {empty}
              </TableCell>
            </TableRow>
          )}
          {!loading &&
            sorted.map((row) => {
              const key = rowKey(row);
              return (
                <TableRow
                  key={key}
                  hover={Boolean(onRowClick)}
                  selected={selected?.has(key)}
                  onClick={onRowClick ? () => onRowClick(row) : undefined}
                  sx={{ cursor: onRowClick ? "pointer" : undefined }}
                >
                  {selectable && (
                    <TableCell padding="checkbox" onClick={(e) => e.stopPropagation()}>
                      <Checkbox
                        size="small"
                        checked={Boolean(selected?.has(key))}
                        onChange={() => toggle(key)}
                        inputProps={{ "aria-label": `Select row ${key}` }}
                      />
                    </TableCell>
                  )}
                  {columns.map((c) => (
                    <TableCell key={c.key} align={c.align ?? "left"} sx={c.align === "right" ? numeric : undefined}>
                      {c.render(row)}
                    </TableCell>
                  ))}
                </TableRow>
              );
            })}
        </TableBody>
        {hasTotals && !loading && sorted.length > 0 && (
          <TableFooter>
            <TableRow>
              {selectable && <TableCell sx={{ position: "sticky", bottom: 0, bgcolor: tokens.color.surface2 }} />}
              {columns.map((c, i) => (
                <TableCell
                  key={c.key}
                  align={c.align ?? "left"}
                  sx={{
                    position: "sticky",
                    bottom: 0,
                    bgcolor: tokens.color.surface2,
                    fontWeight: 600,
                    color: tokens.color.ink,
                    fontSize: "0.875rem",
                    borderTop: `1px solid ${tokens.color.line}`,
                    ...(c.align === "right" ? numeric : {}),
                  }}
                >
                  {c.total ? c.total(sorted) : i === 0 ? `Total (${sorted.length})` : null}
                </TableCell>
              ))}
            </TableRow>
          </TableFooter>
        )}
      </Table>
      {loading ? null : <Box component="span" sx={{ display: "none" }} aria-live="polite">{`${sorted.length} rows`}</Box>}
    </TableContainer>
  );
}
