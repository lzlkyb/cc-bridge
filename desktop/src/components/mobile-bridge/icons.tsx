/**
 * 手机连接专用的两个图标。公共图标集里没有二维码，手机图标也只在这里用，
 * 所以不往 `ui/icon` 里加条目。
 */
export function QrIcon() {
  return (
    <svg
      className="app-side-icon"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="6" height="6" rx="1" />
      <rect x="15" y="3" width="6" height="6" rx="1" />
      <rect x="3" y="15" width="6" height="6" rx="1" />
      <path d="M15 15h3v3h3v3h-6v-3M21 15v-3M12 3v3M3 12h3M12 9v6M9 12h6M12 21v-3" />
    </svg>
  );
}

export function PhoneIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="6" y="2" width="12" height="20" rx="2.5" />
      <path d="M10 5h4M11 18.5h2" />
    </svg>
  );
}
