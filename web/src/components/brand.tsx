export function LogoMark({ size = 38 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 40 40"
      fill="none"
      role="img"
      aria-label="GSM logo"
      style={{ flex: 'none' }}
    >
      <defs>
        <linearGradient id="gsm-mark-bg" x1="0" y1="0" x2="40" y2="40" gradientUnits="userSpaceOnUse">
          <stop stopColor="#152033" />
          <stop offset="1" stopColor="#0a0f17" />
        </linearGradient>
        <linearGradient id="gsm-mark-fg" x1="10" y1="14" x2="30" y2="29" gradientUnits="userSpaceOnUse">
          <stop stopColor="#6ff0b8" />
          <stop offset="1" stopColor="#29b57b" />
        </linearGradient>
      </defs>
      <rect x="0.5" y="0.5" width="39" height="39" rx="11" fill="url(#gsm-mark-bg)" stroke="rgba(61,220,151,0.38)" />
      <path
        d="M12.6 14.5h14.8a5 5 0 0 1 4.7 6.7l-1.5 4.9a3.7 3.7 0 0 1-6.2 1.5l-2-1.9h-6.8l-2 1.9a3.7 3.7 0 0 1-6.2-1.5l-1.5-4.9a5 5 0 0 1 4.7-6.7Z"
        fill="url(#gsm-mark-fg)"
      />
      <circle cx="15" cy="21" r="4" fill="#08110d" />
      <path d="M13 21h4M15 19v4" stroke="#3ddc97" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="24.6" cy="19" r="1.15" fill="#08110d" />
      <circle cx="27" cy="21.6" r="1.15" fill="#08110d" />
      <circle cx="24.6" cy="24.2" r="1.15" fill="#08110d" />
    </svg>
  );
}
