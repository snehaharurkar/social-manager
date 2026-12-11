import React, { useState, useId } from 'react';

export interface LineSeriesConfig {
  key: string;
  label: string;
  color: string;
  fillColor?: string;
}

interface InteractiveLineChartProps {
  data: Array<Record<string, any>>;
  series: LineSeriesConfig[];
  height?: number;
  emptyTitle?: string;
  emptySubtitle?: string;
}

function buildSmoothPath(points: Array<{ x: number; y: number }>): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0].x} ${points[0].y}`;
  let d = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const cx = (p0.x + p1.x) / 2;
    d += ` C ${cx.toFixed(2)} ${p0.y.toFixed(2)}, ${cx.toFixed(2)} ${p1.y.toFixed(2)}, ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`;
  }
  return d;
}

export const InteractiveLineChart: React.FC<InteractiveLineChartProps> = ({
  data,
  series,
  height = 220,
  emptyTitle = 'No data in selected range',
  emptySubtitle = 'Publish or sync social activity to populate this timeline.'
}) => {
  const uid = useId().replace(/:/g, '');
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(new Set());
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const visibleSeries = series.filter(s => !hiddenKeys.has(s.key));
  const toggleSeries = (key: string) => {
    setHiddenKeys(prev => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else if (visibleSeries.length > 1) {
        next.add(key);
      }
      return next;
    });
  };

  const vbWidth = 640;
  const vbHeight = height;
  const padLeft = 36;
  const padRight = 16;
  const padTop = 16;
  const padBottom = 28;
  const plotW = vbWidth - padLeft - padRight;
  const plotH = vbHeight - padTop - padBottom;

  let maxVal = 0;
  for (const row of data) {
    for (const s of visibleSeries) {
      const v = Number(row[s.key] ?? 0);
      if (Number.isFinite(v) && v > maxVal) maxVal = v;
    }
  }
  const yMax = Math.max(4, Math.ceil(maxVal * 1.15));
  const hasAnyNonZero = maxVal > 0;

  const getX = (idx: number) => {
    if (data.length <= 1) return padLeft + plotW / 2;
    return padLeft + (idx / (data.length - 1)) * plotW;
  };
  const getY = (val: number) => padTop + plotH - (Math.max(0, val) / yMax) * plotH;

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map(ratio => ({
    ratio,
    val: Math.round(yMax * ratio),
    y: padTop + plotH - ratio * plotH
  }));

  const labelStep = data.length > 14 ? Math.ceil(data.length / 7) : data.length > 8 ? 2 : 1;
  const hoveredRow = hoverIdx !== null && data[hoverIdx] ? data[hoverIdx] : null;
  const hoveredX = hoverIdx !== null ? getX(hoverIdx) : 0;

  return (
    <div className="space-y-3">
      {/* Interactive Legend */}
      <div className="flex flex-wrap items-center gap-2">
        {series.map(s => {
          const active = !hiddenKeys.has(s.key);
          return (
            <button
              key={s.key}
              type="button"
              onClick={() => toggleSeries(s.key)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium border transition ${
                active
                  ? 'bg-white border-slate-200 text-slate-700 shadow-2xs'
                  : 'bg-slate-50 border-slate-200/60 text-slate-400 opacity-60'
              }`}
            >
              <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: s.color }} />
              <span>{s.label}</span>
            </button>
          );
        })}
      </div>

      {data.length === 0 ? (
        <div className="h-[200px] rounded-xl border border-dashed border-slate-200 bg-slate-50/60 flex flex-col items-center justify-center text-center px-4">
          <p className="text-xs font-semibold text-slate-700">{emptyTitle}</p>
          <p className="text-[11px] text-slate-400 mt-1">{emptySubtitle}</p>
        </div>
      ) : (
        <div className="relative select-none" onMouseLeave={() => setHoverIdx(null)}>
          <svg
            viewBox={`0 0 ${vbWidth} ${vbHeight}`}
            className="w-full h-auto overflow-visible"
            role="img"
            aria-label="Interactive line chart"
          >
            <defs>
              {series.map(s => (
                <linearGradient key={s.key} id={`${uid}-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={s.fillColor || s.color} stopOpacity="0.22" />
                  <stop offset="100%" stopColor={s.fillColor || s.color} stopOpacity="0.0" />
                </linearGradient>
              ))}
            </defs>

            {/* Horizontal Gridlines & Y Labels */}
            {yTicks.map(t => (
              <g key={t.ratio}>
                <line
                  x1={padLeft}
                  y1={t.y}
                  x2={vbWidth - padRight}
                  y2={t.y}
                  stroke="#e2e8f0"
                  strokeWidth="1"
                  strokeDasharray={t.ratio === 0 ? undefined : '3 3'}
                />
                <text
                  x={padLeft - 8}
                  y={t.y + 3}
                  textAnchor="end"
                  className="fill-slate-400 text-[10px]"
                  style={{ fontVariantNumeric: 'tabular-nums' }}
                >
                  {t.val}
                </text>
              </g>
            ))}

            {/* Series Areas & Curves */}
            {visibleSeries.map((s, sIdx) => {
              const pts = data.map((row, i) => ({
                x: getX(i),
                y: getY(Number(row[s.key] ?? 0))
              }));
              const linePath = buildSmoothPath(pts);
              const areaPath =
                pts.length > 0
                  ? `${linePath} L ${pts[pts.length - 1].x.toFixed(2)} ${(padTop + plotH).toFixed(2)} L ${pts[0].x.toFixed(2)} ${(padTop + plotH).toFixed(2)} Z`
                  : '';

              return (
                <g key={s.key}>
                  {sIdx === 0 && hasAnyNonZero && (
                    <path d={areaPath} fill={`url(#${uid}-${s.key})`} className="transition-all duration-300" />
                  )}
                  <path
                    d={linePath}
                    fill="none"
                    stroke={s.color}
                    strokeWidth="2.25"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="transition-all duration-300"
                  />
                  {data.length <= 16 &&
                    pts.map((pt, idx) => (
                      <circle
                        key={idx}
                        cx={pt.x}
                        cy={pt.y}
                        r={hoverIdx === idx ? 4.5 : 2.5}
                        fill={hoverIdx === idx ? s.color : '#ffffff'}
                        stroke={s.color}
                        strokeWidth="2"
                        className="transition-all duration-150"
                      />
                    ))}
                </g>
              );
            })}

            {/* Hover Crosshair */}
            {hoverIdx !== null && (
              <g>
                <line
                  x1={hoveredX}
                  y1={padTop}
                  x2={hoveredX}
                  y2={padTop + plotH}
                  stroke="#6366f1"
                  strokeWidth="1"
                  strokeDasharray="3 3"
                  opacity="0.7"
                />
                {visibleSeries.map(s => {
                  const yVal = getY(Number(hoveredRow?.[s.key] ?? 0));
                  return (
                    <circle
                      key={s.key}
                      cx={hoveredX}
                      cy={yVal}
                      r="5"
                      fill={s.color}
                      stroke="#ffffff"
                      strokeWidth="2"
                    />
                  );
                })}
              </g>
            )}

            {/* X-Axis Labels */}
            {data.map((row, idx) => {
              if (idx % labelStep !== 0 && idx !== data.length - 1) return null;
              return (
                <text
                  key={idx}
                  x={getX(idx)}
                  y={vbHeight - 6}
                  textAnchor="middle"
                  className="fill-slate-400 text-[10px]"
                >
                  {row.label}
                </text>
              );
            })}

            {/* Invisible Hover Hit Targets */}
            {data.map((row, idx) => {
              const colW = data.length > 1 ? plotW / (data.length - 1) : plotW;
              const xStart = Math.max(padLeft, getX(idx) - colW / 2);
              return (
                <rect
                  key={`hit-${idx}`}
                  x={xStart}
                  y={padTop}
                  width={Math.max(12, colW)}
                  height={plotH}
                  fill="transparent"
                  className="cursor-crosshair"
                  onMouseEnter={() => setHoverIdx(idx)}
                  onFocus={() => setHoverIdx(idx)}
                  tabIndex={0}
                  aria-label={`${row.label}: ${visibleSeries.map(s => `${s.label} ${row[s.key] ?? 0}`).join(', ')}`}
                />
              );
            })}
          </svg>

          {/* Floating Tooltip */}
          {hoveredRow && hoverIdx !== null && (
            <div
              role="tooltip"
              className="pointer-events-none absolute top-2 z-20 min-w-[150px] rounded-xl border border-slate-200/90 bg-white/95 backdrop-blur-sm px-3 py-2 shadow-lg text-[11px]"
              style={{
                left: `${Math.min(72, Math.max(4, (hoveredX / vbWidth) * 100))}%`
              }}
            >
              <p className="font-semibold text-slate-900 mb-1">{hoveredRow.label}</p>
              <div className="space-y-0.5">
                {visibleSeries.map(s => (
                  <div key={s.key} className="flex items-center justify-between gap-3">
                    <span className="flex items-center gap-1.5 text-slate-600">
                      <span className="w-2 h-2 rounded-full" style={{ backgroundColor: s.color }} />
                      {s.label}
                    </span>
                    <span className="font-semibold text-slate-900 tabular-nums">{hoveredRow[s.key] ?? 0}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {!hasAnyNonZero && (
            <div className="mt-1 text-center text-[11px] text-slate-400">
              0 events recorded in this date range — chart updates automatically as activity occurs.
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export interface DonutSegment {
  id: string;
  label: string;
  value: number;
  color: string;
}

interface InteractiveDonutChartProps {
  segments: DonutSegment[];
  centerValue: string | number;
  centerLabel: string;
  onSegmentClick?: (id: string) => void;
  emptyText?: string;
}

export const InteractiveDonutChart: React.FC<InteractiveDonutChartProps> = ({
  segments,
  centerValue,
  centerLabel,
  onSegmentClick,
  emptyText = 'No items recorded yet.'
}) => {
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const total = segments.reduce((sum, s) => sum + Math.max(0, s.value), 0);
  const activeSeg = segments.find(s => s.id === hoveredId) || null;

  const size = 160;
  const strokeWidth = 20;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;

  let cumulativePct = 0;
  const arcs = segments
    .filter(s => s.value > 0)
    .map(s => {
      const pct = total > 0 ? s.value / total : 0;
      const dashLength = pct * circumference;
      const dashOffset = -cumulativePct * circumference;
      cumulativePct += pct;
      return {
        ...s,
        pct: Math.round(pct * 100),
        dashLength,
        dashOffset
      };
    });

  return (
    <div className="flex flex-col sm:flex-row items-center gap-5">
      <div className="relative w-40 h-40 shrink-0 flex items-center justify-center">
        <svg viewBox={`0 0 ${size} ${size}`} className="w-full h-full -rotate-90" role="img" aria-label={centerLabel}>
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke="#f1f5f9"
            strokeWidth={strokeWidth}
          />
          {arcs.map(arc => {
            const isHovered = hoveredId === arc.id;
            return (
              <circle
                key={arc.id}
                cx={size / 2}
                cy={size / 2}
                r={radius}
                fill="none"
                stroke={arc.color}
                strokeWidth={isHovered ? strokeWidth + 4 : strokeWidth}
                strokeDasharray={`${Math.max(2, arc.dashLength - 2)} ${circumference}`}
                strokeDashoffset={arc.dashOffset}
                className={`transition-all duration-200 ${onSegmentClick ? 'cursor-pointer' : ''}`}
                onMouseEnter={() => setHoveredId(arc.id)}
                onMouseLeave={() => setHoveredId(null)}
                onClick={() => onSegmentClick?.(arc.id)}
                role={onSegmentClick ? 'button' : undefined}
                tabIndex={onSegmentClick ? 0 : undefined}
                aria-label={`${arc.label}: ${arc.value} (${arc.pct}%)`}
                onKeyDown={e => {
                  if (onSegmentClick && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault();
                    onSegmentClick(arc.id);
                  }
                }}
              />
            );
          })}
        </svg>

        <div className="absolute inset-0 flex flex-col items-center justify-center text-center pointer-events-none px-4">
          <span className="text-xl font-semibold text-slate-900 tabular-nums leading-none">
            {activeSeg ? activeSeg.value : centerValue}
          </span>
          <span className="text-[10px] font-medium text-slate-500 mt-1 truncate max-w-[90px]">
            {activeSeg ? `${activeSeg.label} (${total > 0 ? Math.round((activeSeg.value / total) * 100) : 0}%)` : centerLabel}
          </span>
        </div>
      </div>

      {/* Interactive Segment List */}
      <div className="flex-1 w-full space-y-2">
        {total === 0 ? (
          <p className="text-xs text-slate-500">{emptyText}</p>
        ) : null}
        {segments.map(seg => {
          const pct = total > 0 ? Math.round((seg.value / total) * 100) : 0;
          const isHovered = hoveredId === seg.id;
          return (
            <button
              key={seg.id}
              type="button"
              onMouseEnter={() => setHoveredId(seg.id)}
              onMouseLeave={() => setHoveredId(null)}
              onClick={() => onSegmentClick?.(seg.id)}
              className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-xl text-xs border transition ${
                isHovered
                  ? 'bg-slate-50 border-indigo-200 shadow-2xs'
                  : 'bg-white border-slate-200/70 hover:bg-slate-50/70'
              } ${onSegmentClick ? 'cursor-pointer' : 'cursor-default'}`}
            >
              <span className="flex items-center gap-2 min-w-0">
                <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: seg.color }} />
                <span className="font-medium text-slate-700 truncate">{seg.label}</span>
              </span>
              <span className="flex items-center gap-2 shrink-0 tabular-nums">
                <span className="font-semibold text-slate-900">{seg.value}</span>
                <span className="text-[11px] text-slate-400 w-9 text-right">{pct}%</span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
};

export interface WeeklyBarPoint {
  day: string;
  published: number;
  scheduled: number;
  failed: number;
  total: number;
}

export const InteractiveBarChart: React.FC<{ data: WeeklyBarPoint[] }> = ({ data }) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const maxVal = Math.max(4, ...data.map(d => d.total));
  const hovered = hoverIdx !== null ? data[hoverIdx] : null;

  return (
    <div className="relative select-none" onMouseLeave={() => setHoverIdx(null)}>
      {hovered && (
        <div
          role="tooltip"
          className="mb-2 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/90 px-3 py-1.5 text-[11px]"
        >
          <span className="font-semibold text-slate-900">{hovered.day}</span>
          <div className="flex items-center gap-3 tabular-nums">
            <span className="text-indigo-700 font-medium">Published: {hovered.published}</span>
            <span className="text-violet-700 font-medium">Scheduled: {hovered.scheduled}</span>
            <span className="text-rose-700 font-medium">Failed: {hovered.failed}</span>
          </div>
        </div>
      )}

      <div className="grid grid-cols-7 gap-2 items-end h-36 pt-2">
        {data.map((d, idx) => {
          const totalPct = maxVal > 0 ? Math.max(6, Math.round((d.total / maxVal) * 100)) : 6;
          const pubPct = d.total > 0 ? Math.round((d.published / d.total) * 100) : 0;
          const schPct = d.total > 0 ? Math.round((d.scheduled / d.total) * 100) : 0;
          const failPct = Math.max(0, 100 - pubPct - schPct);
          const isHovered = hoverIdx === idx;

          return (
            <button
              key={d.day}
              type="button"
              onMouseEnter={() => setHoverIdx(idx)}
              onFocus={() => setHoverIdx(idx)}
              aria-label={`${d.day}: ${d.total} total (${d.published} published, ${d.scheduled} scheduled, ${d.failed} failed)`}
              className="flex flex-col items-center gap-1.5 h-full justify-end group focus:outline-none"
            >
              <span className="text-[10px] font-semibold text-slate-500 tabular-nums opacity-80 group-hover:text-indigo-700">
                {d.total}
              </span>
              <div
                className={`w-full max-w-[36px] flex-1 flex items-end rounded-lg px-0.5 py-0.5 transition ${
                  isHovered ? 'bg-indigo-50/70' : ''
                }`}
              >
                <div
                  className="w-full rounded-md overflow-hidden flex flex-col-reverse transition-all duration-300"
                  style={{ height: d.total > 0 ? `${totalPct}%` : '6px' }}
                >
                  {d.total === 0 ? (
                    <div className="w-full h-full bg-slate-200/75 rounded-md" />
                  ) : (
                    <>
                      {d.published > 0 && (
                        <div className="w-full bg-indigo-500" style={{ height: `${pubPct}%` }} />
                      )}
                      {d.scheduled > 0 && (
                        <div className="w-full bg-violet-400" style={{ height: `${schPct}%` }} />
                      )}
                      {d.failed > 0 && (
                        <div className="w-full bg-rose-500" style={{ height: `${failPct}%` }} />
                      )}
                    </>
                  )}
                </div>
              </div>
              <span className={`text-[11px] font-medium ${isHovered ? 'text-indigo-700 font-semibold' : 'text-slate-500'}`}>
                {d.day}
              </span>
            </button>
          );
        })}
      </div>

      {/* Legend */}
      <div className="flex items-center justify-end gap-4 mt-3 text-[10px] text-slate-500">
        <span className="inline-flex items-center gap-1.5">
          <span className="w-2 h-2 rounded-full bg-indigo-500" /> Published
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-2 h-2 rounded-full bg-violet-400" /> Scheduled
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-2 h-2 rounded-full bg-rose-500" /> Failed
        </span>
      </div>
    </div>
  );
};
