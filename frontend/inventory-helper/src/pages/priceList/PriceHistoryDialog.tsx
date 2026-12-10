import { useEffect, useMemo, useRef, useState } from "react";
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
  Typography,
} from "@mui/material";
import {
  CartesianGrid,
  Legend,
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
  historyTimeline,
  money,
  productTitle,
  segmentText,
  shortDate,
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

// One colour per vendor, in a fixed order (the reference categorical palette, checked for colour-blind separation on
// adjacent lines). A vendor keeps its colour by its place in the alphabetical list. Past eight vendors the rest are
// in the table only, never in a made-up colour.
const SERIES_COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const PAID_COLOR = "#191919";
const AXIS_TEXT = "#666666";
const GRID = "#e5e7eb";
const DAY_MS = 24 * 60 * 60 * 1000;

const cardTitle = (group: OfferGroup) =>
  group.ours.length > 0
    ? group.ours.map(productTitle).join(" / ")
    : [group.offers[0].brand, group.offers[0].productName].filter(Boolean).join(" · ");

/** "What we paid" points: a diamond (8px across, with a white ring) where there is a payment, nothing elsewhere. */
const PaidDot = (props: { cx?: number; cy?: number; value?: number | null; index?: number }) => {
  const { cx, cy, value, index } = props;
  if (value === null || value === undefined || cx === undefined || cy === undefined) return <g key={`paid-${index}`} />;
  const r = 5;
  return (
    <path
      key={`paid-${index}`}
      d={`M${cx} ${cy - r} L${cx + r} ${cy} L${cx} ${cy + r} L${cx - r} ${cy} Z`}
      fill={PAID_COLOR}
      stroke="#ffffff"
      strokeWidth={2}
    />
  );
};

type TipProps = {
  active?: boolean;
  label?: number;
  payload?: { dataKey?: string | number; name?: string; value?: number | null; color?: string; payload?: TimelineRow }[];
};

/** The hover card: the date, then each vendor's price at that moment, then what we paid that day. */
const HistoryTip = ({ active, label, payload }: TipProps) => {
  if (!active || !payload || label === undefined) return null;
  const shown = payload.filter((item) => item.value !== null && item.value !== undefined);
  if (shown.length === 0) return null;
  return (
    <Paper elevation={3} sx={{ px: 1.5, py: 1 }}>
      <Typography variant="caption" color="text.secondary" component="div">
        {shortDate(label)}
      </Typography>
      {shown.map((item) => (
        <Stack key={String(item.dataKey)} direction="row" spacing={1} alignItems="center">
          <Box sx={{ width: 10, height: 2, bgcolor: item.dataKey === "paid" ? PAID_COLOR : item.color, flexShrink: 0 }} />
          <Typography variant="body2">
            {item.name}: <strong>{money(item.value)}</strong>
            {item.dataKey === "paid" && item.payload?.paidText ? ` (${item.payload.paidText})` : ""}
          </Typography>
        </Stack>
      ))}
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
  const requestRef = useRef(0);

  useEffect(() => {
    if (!group || !token) return;
    requestRef.current += 1;
    const requestId = requestRef.current;
    setData(null);
    setError(null);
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
    () => (data ? { ...data, series: data.series.slice(0, SERIES_COLORS.length) } : null),
    [data]
  );
  const rows = useMemo(() => (charted ? historyTimeline(charted, now) : []), [charted, now]);
  const paid = data?.paid || [];
  const hasChart = rows.length > 0;
  const domain = useMemo((): [number, number] => {
    if (rows.length === 0) return [0, 1];
    const first = rows[0].t;
    const last = rows[rows.length - 1].t;
    return last - first < DAY_MS ? [first - DAY_MS, last + DAY_MS] : [first, last];
  }, [rows]);
  const lineCount = (charted?.series.length || 0) + (paid.length > 0 ? 1 : 0);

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
                    <ChartTooltip content={<HistoryTip />} />
                    {lineCount >= 2 && <Legend wrapperStyle={{ fontSize: 13 }} />}
                    {charted.series.map((series, i) => (
                      <Line
                        key={series.identityKey}
                        dataKey={`s${i}`}
                        name={series.vendorName}
                        type="stepAfter"
                        stroke={SERIES_COLORS[i]}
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
                        dataKey="paid"
                        name="What we paid"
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
                          <Box
                            sx={{ width: 14, height: 3, borderRadius: 1, flexShrink: 0, bgcolor: SERIES_COLORS[i] || "grey.400" }}
                          />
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
                          <Box sx={{ width: 9, height: 9, bgcolor: PAID_COLOR, transform: "rotate(45deg)", flexShrink: 0, mx: "2px" }} />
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
                            Showing the latest 10 of {paid.length}; every one is on the graph.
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
