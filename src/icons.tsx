// Crisp 16px stroke-1.5 line icons (unslop: one size, one stroke, inherits text color).

type IconProps = { size?: number };

const base = (size = 16) => ({
  width: size,
  height: size,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.75,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
  style: { flexShrink: 0 },
});

export function IconPlus({ size }: IconProps) {
  return <svg {...base(size)}><path d="M12 5v14M5 12h14" /></svg>;
}

export function IconBook({ size }: IconProps) {
  return <svg {...base(size)}><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20" /></svg>;
}

export function IconHeadphones({ size }: IconProps) {
  return <svg {...base(size)}><path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3" /></svg>;
}

export function IconChart({ size }: IconProps) {
  return <svg {...base(size)}><path d="M3 3v18h18M8 17v-5M13 17V8M18 17v-3" /></svg>;
}

export function IconRefresh({ size }: IconProps) {
  return <svg {...base(size)}><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16M16 16h5v5" /></svg>;
}

export function IconDownload({ size }: IconProps) {
  return <svg {...base(size)}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3" /></svg>;
}

export function IconLogOut({ size }: IconProps) {
  return <svg {...base(size)}><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" /></svg>;
}

export function IconCloud({ size }: IconProps) {
  return <svg {...base(size)}><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" /></svg>;
}
