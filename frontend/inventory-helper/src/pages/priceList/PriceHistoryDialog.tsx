import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import axios from "axios";
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableRow,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip as ChartTooltip,
  XAxis,
  YAxis,
} from "recharts";
import { getApiUrl } from "../../config/api";
import { apiError } from "./apiError";
import {
  historyRangeOptions,
  historyTimeline,
  money,
  productTitle,
  segmentText,
  shortDate,
  tipLines,
  vendorColorSlots,
  type HistoryRangeId,
  type HistoryResponse,
  type OfferGroup,
  type TimelineRow,
} from "./priceListLogic";

type Props = {
  /** The search card whose history to show; null when closed. */
  group: OfferGroup | null;
  token: string | null;
  onClose: () => void;
};

// One colour per vendor, the same on every card: the first vendor to send a list gets the first colour, the second
// the second, and so on (see vendorColorSlots). Each colour has its own line pattern too, so lines can be told apart
// without relying on colour: any two vendors can meet on a card, and every pair of these colours that is hard to tell
// apart (for colour-blind readers, or at all, like orange and red) has different patterns. A vendor keeps its colour
// and pattern when lines are hidden or the time range changes. Past eight vendors on a card the rest are in the table
// only, never in a made-up colour.
const LINE_STYLES = [
  { color: "#257de0", dash: "" }, // blue, solid
  { color: "#f47230", dash: "8 5" }, // orange, dashes
  { color: "#00b894", dash: "1 5" }, // aqua, dots
  { color: "#f2a600", dash: "10 4 1 4" }, // yellow, dash-dot
  { color: "#ee7fac", dash: "" }, // pink, solid
  { color: "#008a17", dash: "1 5" }, // green, dots
  { color: "#6a4ce2", dash: "8 5" }, // violet, dashes
  { color: "#ec4647", dash: "10 4 1 4" }, // red, dash-dot
];
const PAID_KEY = "paid";
const PAID_COLOR = "#191919";
const AXIS_TEXT = "#666666";
const GRID = "#e5e7eb";
const DAY_MS = 24 * 60 * 60 * 1000;

const cardTitle = (group: OfferGroup) =>
  group.ours.length > 0
    ? group.ours.map(productTitle).join(" / ")
    : [group.offers[0].brand, group.offers[0].productName].filter(Boolean).join(" · ");

type LineInfo = { key: string; name: string; color: string; dash: string };

/** A short sample of a vendor's line (its colour and pattern), for the legend, the hover card and the table. */
const LineSwatch = ({ color, dash, faded = false }: { color: string; dash: string; faded?: boolean }) => (
  <svg width="24" height="8" aria-hidden="true" style={{ flexShrink: 0, opacity: faded ? 0.35 : 1 }}>
    <line x1="2" y1="4" x2="22" y2="4" stroke={color} strokeWidth={2} strokeLinecap="round" strokeDasharray={dash || undefined} />
  </svg>
);

const PaidSwatch = ({ faded = false }: { faded?: boolean }) => (
  <Box
    aria-hidden="true"
    sx={{ width: 9, height: 9, bgcolor: PAID_COLOR, transform: "rotate(45deg)", flexShrink: 0, mx: "7px", opacity: faded ? 0.35 : 1 }}
  />
);

/** "What we paid" points: a diamond (8px across, with a white ring) where there is a payment, nothing elsewhere. */
const PaidDot = (props: { cx?: number; cy?: number; value?: number | null; index?: number }) => {
  const { cx, cy, value, index } = props;
  if (value === null || value === undefined || cx === undefined || cy === undefined) return <g key={`paid-${index}`} />;
  const r = 5;
  return (
    <path
      key={`paid-${index}`}
      d={`M${cx} ${cy - r} L${cx + r} ${cy} L${cx} ${cy + r} L${cx - r} ${cy} Z`}
      data-paid-dot=""
      fill={PAID_COLOR}
      stroke="#ffffff"
      strokeWidth={2}
    />
  );
};

type TipProps = {
  active?: boolean;
  label?: number;
  payload?: { payload?: TimelineRow }[];
  lines: LineInfo[];
  hidden: ReadonlySet<string>;
  now: Date;
};

/** The hover card: the date, then each shown vendor's price at that moment, cheapest first, then what we paid that day. */
const HistoryTip = ({ active, label, payload, lines, hidden, now }: TipProps) => {
  const row = payload?.[0]?.payload;
  if (!active || !row || label === undefined) return null;
  const vendors = tipLines(row, lines, hidden);
  const paid = !hidden.has(PAID_KEY) && typeof row.paid === "number" ? row.paid : null;
  if (vendors.length === 0 && paid === null) return null;
  const styleOf = new Map(lines.map((line) => [line.key, line]));
  return (
    <Paper elevation={3} sx={{ px: 1.5, py: 1 }} data-history-tip="">
      <Typography variant="caption" color="text.secondary" component="div">
        {shortDate(label, now)}
      </Typography>
      {vendors.map((line) => (
        <Stack key={line.key} direction="row" spacing={1} alignItems="center" data-history-tip-line="">
          <LineSwatch color={styleOf.get(line.key)?.color || PAID_COLOR} dash={styleOf.get(line.key)?.dash || ""} />
          <Typography variant="body2">
            {line.name}: <strong>{money(line.price)}</strong>
            {line.cheapest && (
              <Box component="span" sx={{ color: "success.dark" }}>
                {" "}
                · cheapest
              </Box>
            )}
          </Typography>
        </Stack>
      ))}
      {paid !== null && (
        <Stack direction="row" spacing={1} alignItems="center" data-history-tip-line="">
          <PaidSwatch />
          <Typography variant="body2">
            We paid <strong>{money(paid)}</strong>
            {row.paidText ? ` (${row.paidText})` : ""}
          </Typography>
        </Stack>
      )}
    </Paper>
  );
};

/**
 * "Price history" for one search card: each vendor's price for the item over time from the lists they sent (a step
 * where a new list changed it, a break where the item was missing from a list), plus what we paid on invoices (for
 * people who may see cost). The same facts are in the table under the graph.
 */
const PriceHistoryDialog = ({ group, token, onClose }: Props) => {
  const [data, setData] = useState<HistoryResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // "Today" for the graph's current prices: when the history was loaded.
  const [now, setNow] = useState(() => new Date());
  // The chosen time range (null: the shortest one with something in it), and the lines hidden from the legend.
  const [range, setRange] = useState<HistoryRangeId | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const requestRef = useRef(0);

  useEffect(() => {
    if (!group || !token) return;
    requestRef.current += 1;
    const requestId = requestRef.current;
    setData(null);
    setError(null);
    setRange(null);
    setHidden(new Set());
    setLoading(true);
    axios
      .get<HistoryResponse>(getApiUrl("api/price-list/history"), {
        params: {
          keys: group.offers.map((offer) => offer.identityKey),
          upc: group.upc || group.ours.find((product) => product.upc)?.upc || undefined,
          skus: group.ours.map((product) => product.sku),
        },
        headers: { Authorization: `Bearer ${token}` },
      })
      .then((response) => {
        if (requestId === requestRef.current) {
          setNow(new Date());
          setData(response.data);
        }
      })
      .catch((err) => {
        if (requestId === requestRef.current) setError(apiError(err, "Failed to load the price history."));
      })
      .finally(() => {
        if (requestId === requestRef.current) setLoading(false);
      });
  }, [group, token]);

  const charted = useMemo(
    () => (data ? { ...data, series: data.series.slice(0, LINE_STYLES.length) } : null),
    [data]
  );
  const lines = useMemo((): LineInfo[] => {
    const series = charted?.series || [];
    const slots = vendorColorSlots(series, LINE_STYLES.length);
    return series.map((item, i) => ({ key: `s${i}`, name: item.vendorName, ...LINE_STYLES[slots[i]] }));
  }, [charted]);
  const ranges = useMemo(() => (charted ? historyRangeOptions(charted, now) : []), [charted, now]);
  const chosen = ranges.find((option) => option.id === range) || ranges[0];
  const start = chosen?.start;
  const rows = useMemo(
    () => (charted && start !== undefined ? historyTimeline(charted, now, start) : []),
    [charted, now, start]
  );
  const paid = data?.paid || [];
  const hasChart = rows.length > 0;
  // From the range's start to today (a day either side when that is under a day, so the lines can be seen).
  const domain = useMemo((): [number, number] => {
    if (start === undefined) return [0, 1];
    const end = now.getTime();
    return end - start < DAY_MS ? [start - DAY_MS, end + DAY_MS] : [start, end];
  }, [start, now]);
  const showLegend = lines.length + (paid.length > 0 ? 1 : 0) >= 2;
  const toggleLine = (key: string) =>
    setHidden((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const legendItem = (key: string, name: string, swatch: (faded: boolean) => ReactNode) => {
    const off = hidden.has(key);
    return (
      <Button
        key={key}
        size="small"
        color="inherit"
        aria-pressed={!off}
        title={off ? "Show this line" : "Hide this line"}
        data-history-legend={name}
        onClick={() => toggleLine(key)}
        startIcon={swatch(off)}
        sx={{ textTransform: "none", fontWeight: 400, minWidth: 0, px: 0.75, py: 0.25, color: off ? "text.disabled" : "text.secondary" }}
      >
        <Box component="span" sx={{ textDecoration: off ? "line-through" : "none" }}>
          {name}
        </Box>
      </Button>
    );
  };

  return (
    <Dialog open={Boolean(group)} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>Price history</DialogTitle>
      <DialogContent dividers>
        {group && (
          <Stack spacing={2}>
            <Box>
              <Typography fontWeight={700}>{cardTitle(group)}</Typography>
              <Typography variant="body2" color="text.secondary">
                {data?.since
                  ? `Each vendor's price from the lists they sent since ${shortDate(data.since, now)}. A step is the day a new list changed the price.`
                  : "Each vendor's price from the lists they send."}
                {paid.length > 0 ? " Black diamonds are what we paid on invoices." : ""}
              </Typography>
            </Box>

            {loading && <CircularProgress size={24} />}
            {error && <Alert severity="error">{error}</Alert>}
            {data && !hasChart && (
              <Alert severity="info">No price history yet. Prices are recorded each time a vendor's list is uploaded.</Alert>
            )}

            {hasChart && (showLegend || ranges.length > 1) && (
              <Stack direction="row" alignItems="flex-start" justifyContent="space-between" spacing={1} sx={{ mb: -1 }}>
                {showLegend ? (
                  <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.25, ml: -0.75 }} aria-label="Lines on the graph (click to hide or show)" role="group">
                    {lines.map((line) => legendItem(line.key, line.name, (faded) => <LineSwatch color={line.color} dash={line.dash} faded={faded} />))}
                    {paid.length > 0 && legendItem(PAID_KEY, "What we paid", (faded) => <PaidSwatch faded={faded} />)}
                  </Box>
                ) : (
                  <Box />
                )}
                {ranges.length > 1 && (
                  <ToggleButtonGroup
                    size="small"
                    exclusive
                    value={chosen?.id}
                    onChange={(_, value: HistoryRangeId | null) => value && setRange(value)}
                    aria-label="Time range"
                    sx={{ flexShrink: 0 }}
                  >
                    {ranges.map((option) => (
                      <ToggleButton key={option.id} value={option.id} sx={{ textTransform: "none", py: 0.25, px: 1.25 }}>
                        {option.label}
                      </ToggleButton>
                    ))}
                  </ToggleButtonGroup>
                )}
              </Stack>
            )}

            {hasChart && charted && (
              <Box data-price-history-chart="" sx={{ height: 300 }}>
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={rows} margin={{ top: 8, right: 16, bottom: 4, left: 4 }}>
                    <CartesianGrid vertical={false} stroke={GRID} />
                    <XAxis
                      dataKey="t"
                      type="number"
                      scale="time"
                      domain={domain}
                      tickFormatter={(t: number) => shortDate(t, now)}
                      tick={{ fontSize: 12, fill: AXIS_TEXT }}
                      stroke={GRID}
                      minTickGap={24}
                    />
                    <YAxis
                      tickFormatter={(v: number) => money(v)}
                      tick={{ fontSize: 12, fill: AXIS_TEXT }}
                      stroke={GRID}
                      width={64}
                      domain={["auto", "auto"]}
                    />
                    <ChartTooltip content={<HistoryTip lines={lines} hidden={hidden} now={now} />} />
                    {lines.map((line) => (
                      <Line
                        key={line.key}
                        dataKey={line.key}
                        name={line.name}
                        hide={hidden.has(line.key)}
                        type="stepAfter"
                        stroke={line.color}
                        strokeDasharray={line.dash || undefined}
                        strokeWidth={2}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        dot={false}
                        activeDot={{ r: 4, stroke: "#ffffff", strokeWidth: 2 }}
                        connectNulls={false}
                        isAnimationActive={false}
                      />
                    ))}
                    {paid.length > 0 && (
                      <Line
                        dataKey={PAID_KEY}
                        name="What we paid"
                        hide={hidden.has(PAID_KEY)}
                        stroke="transparent"
                        legendType="diamond"
                        dot={PaidDot}
                        activeDot={false}
                        connectNulls={false}
                        isAnimationActive={false}
                      />
                    )}
                  </LineChart>
                </ResponsiveContainer>
              </Box>
            )}

            {data && data.series.length > 0 && (
              <Table size="small" aria-label="Price history by vendor">
                <TableBody>
                  {data.series.map((series, i) => (
                    <TableRow key={series.identityKey} data-history-vendor={series.vendorName}>
                      <TableCell sx={{ width: "32%", verticalAlign: "top" }}>
                        <Stack direction="row" spacing={1} alignItems="center">
                          <LineSwatch color={lines[i]?.color || "#9e9e9e"} dash={lines[i]?.dash || ""} />
                          <Typography variant="body2" fontWeight={600}>
                            {series.vendorName}
                          </Typography>
                        </Stack>
                        {series.productName && (
                          <Typography variant="caption" color="text.secondary">
                            “{series.productName}”
                          </Typography>
                        )}
                      </TableCell>
                      <TableCell>
                        {[...series.segments].reverse().map((segment) => (
                          <Typography key={`${segment.from}-${segment.price}`} variant="body2" data-history-segment="">
                            {segmentText(segment, now)}
                          </Typography>
                        ))}
                        {!series.segments[series.segments.length - 1]?.current && (
                          <Typography variant="caption" color="text.secondary">
                            Not on their current list.
                          </Typography>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                  {paid.length > 0 && (
                    <TableRow data-history-vendor="What we paid">
                      <TableCell sx={{ verticalAlign: "top" }}>
                        <Stack direction="row" spacing={1} alignItems="center">
                          <PaidSwatch />
                          <Typography variant="body2" fontWeight={600}>
                            What we paid
                          </Typography>
                        </Stack>
                      </TableCell>
                      <TableCell>
                        {[...paid].reverse().slice(0, 10).map((point, i) => (
                          <Typography key={`${point.date}-${i}`} variant="body2" data-history-segment="">
                            {money(point.price)} · {shortDate(point.date, now)}
                            {point.vendorName ? ` · ${point.vendorName}` : ""}
                            {point.invoice ? ` · invoice ${point.invoice}` : ""}
                          </Typography>
                        ))}
                        {paid.length > 10 && (
                          <Typography variant="caption" color="text.secondary">
                            Showing the latest 10 of {paid.length}.
                          </Typography>
                        )}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            )}
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Close</Button>
      </DialogActions>
    </Dialog>
  );
};

export default PriceHistoryDialog;
